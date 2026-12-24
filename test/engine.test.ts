// Runs the real Agent SDK against a local fake of the Messages API: checks the wiring without a key or spend.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { ClaudeEngine, type BuildTools, type CallContext } from '../src/engine.js';
import { Gate } from '../src/gate.js';
import { Brief } from '../src/types.js';
import { FakeUI, tmp } from './helpers.js';

type Block = { type: 'text'; text: string } | { type: 'tool_use'; name: string; input: unknown };
let script: ((body: any) => Block[])[] = [];
const requests: any[] = [];
const http = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  if (!req.url!.startsWith('/v1/messages') || req.url!.includes('count_tokens')) return void res.writeHead(404, { 'content-type': 'application/json' }).end('{"type":"error","error":{"type":"not_found_error","message":"no"}}');
  if (req.headers['x-api-key'] === 'sk-bad') return void res.writeHead(401, { 'content-type': 'application/json' }).end('{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}');
  const body = JSON.parse(raw);
  const main = body.tools?.length > 0;
  if (main) requests.push(body);
  const blocks = main ? script.shift()?.(body) ?? [{ type: 'text', text: 'end' } as Block] : [{ type: 'text', text: 'ok' } as Block];
  const stop = blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
  const content = blocks.map((b, i) => (b.type === 'tool_use' ? { ...b, id: `toolu_${Date.now()}_${i}` } : b));
  const msg = { id: `msg_${Math.random()}`, type: 'message', role: 'assistant', model: body.model, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 10 } };
  if (!body.stream) return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...msg, content, stop_reason: stop }));
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const send = (e: any) => res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  send({ type: 'message_start', message: { ...msg, content: [], stop_reason: null } });
  content.forEach((b: any, index) => {
    send({ type: 'content_block_start', index, content_block: b.type === 'text' ? { type: 'text', text: '' } : { ...b, input: {} } });
    send({ type: 'content_block_delta', index, delta: b.type === 'text' ? { type: 'text_delta', text: b.text } : { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
    send({ type: 'content_block_stop', index });
  });
  send({ type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 10 } });
  send({ type: 'message_stop' }); res.end();
});
before(async () => { await new Promise<void>((r) => http.listen(0, '127.0.0.1', r)); process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(http.address() as AddressInfo).port}`; process.env.HOME = tmp(); });
after(() => { http.closeAllConnections(); http.close(); });

let rejected = 0;
const auth = { key: async () => 'sk-test', reject: () => { rejected++; } };
const ctx = (): CallContext & { usd: number } => { const c = { usd: 0, budgetUsd: 5, signal: new AbortController().signal, spent: (n: number) => { c.usd += n; }, log: () => {} }; return c; };

test('structured answers come back typed, with cost', async () => {
  const brief = { name: 'n', summary: 's', users: 'u', mustHaves: ['m'], outOfScope: [], commercial: false };
  script = [(b) => { const t = b.tools.find((x: any) => /structured/i.test(x.name)); return [{ type: 'tool_use', name: t.name, input: brief }]; }];
  const c = ctx();
  assert.deepEqual(await new ClaudeEngine(auth).structured('brief', Brief, 'go', c), brief);
  assert.ok(c.usd > 0);
  assert.equal(requests[0].model, 'claude-opus-5-6');
}, );
test('build: escapes are denied, edits and commands go through the gate', async () => {
  const root = tmp(); const outside = join(tmp(), 'evil.txt'); const ran: string[] = [];
  requests.length = 0;
  script = [
    () => [{ type: 'tool_use', name: 'Write', input: { file_path: outside, content: 'x' } }],
    () => [{ type: 'tool_use', name: 'Bash', input: { command: `touch ${outside}` } }],
    () => [{ type: 'tool_use', name: 'Write', input: { file_path: join(root, 'a.txt'), content: 'hello' } }],
    () => [{ type: 'tool_use', name: 'mcp__rogue__run_command', input: { command: 'npm test' } }],
    () => [{ type: 'text', text: 'Built it.' }],
  ];
  const tools: BuildTools = { run: async (c) => { ran.push(c); return 'exit 0'; }, list: async () => '', read: async () => '', borrow: async () => '', decide: async () => '' };
  const ui = new FakeUI('approve', [[/^Write a\.txt$/, 'yes']]);
  const r = await new ClaudeEngine(auth).build({ root, prompt: 'go', tools, gate: new Gate(ui), notes: () => [] }, ctx());
  assert.equal(r.summary, 'Built it.');
  assert.ok(!existsSync(outside));
  assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'hello');
  assert.deepEqual(ran, ['npm test']);
  assert.deepEqual(ui.asked, ['Write a.txt']);
  const names = requests[0].tools.map((t: any) => t.name);
  assert.ok(!names.includes('Bash') && names.includes('mcp__rogue__borrow'), names.join());
});
test('build: the file ends up exactly as the user edited it, and the model is told', async () => {
  const root = tmp(); const a = join(root, 'a.txt'); const b = join(root, 'b.ts');
  writeFileSync(b, 'one\ntwo\nthree\n');
  requests.length = 0;
  script = [
    () => [{ type: 'tool_use', name: 'Write', input: { file_path: a, content: 'model' } }],
    () => [{ type: 'tool_use', name: 'Read', input: { file_path: b } }],
    () => [{ type: 'tool_use', name: 'Edit', input: { file_path: b, old_string: 'two', new_string: 'TWO' } }],
    () => [{ type: 'text', text: 'Done.' }],
  ];
  const none = async () => '';
  const ui = new FakeUI('approve', [[/with your edits/, 'yes'], [/^(Write|Edit)/, 'edit']]);
  ui.edits = ['mine\n', 'one\nmy two   \nthree\n'];
  await new ClaudeEngine(auth).build({ root, prompt: 'go', tools: { run: none, list: none, read: none, borrow: none, decide: none }, gate: new Gate(ui), notes: () => [] }, ctx());
  assert.equal(readFileSync(a, 'utf8'), 'mine\n');
  assert.equal(readFileSync(b, 'utf8'), 'one\nmy two   \nthree\n');
  assert.deepEqual(ui.opened, ['model', 'one\nTWO\nthree\n'], 'the editor opens the whole proposed file');
  assert.match(JSON.stringify(requests[1].messages), /user edited this change/);
});
test('messages typed during a build reach the model after the next tool call', async () => {
  const root = tmp(); requests.length = 0; const none = async () => ''; const typed = ['use tabs please'];
  script = [() => [{ type: 'tool_use', name: 'mcp__rogue__run_command', input: { command: 'ls' } }], () => [{ type: 'text', text: 'ok' }]];
  await new ClaudeEngine(auth).build({ root, prompt: 'go', tools: { run: none, list: none, read: none, borrow: none, decide: none }, gate: new Gate(new FakeUI('auto')), notes: () => typed.splice(0) }, ctx());
  assert.match(JSON.stringify(requests[1].messages), /use tabs please/);
});
test('a refused key is dropped', async () => {
  await assert.rejects(new ClaudeEngine({ ...auth, key: async () => 'sk-bad' }).structured('brief', Brief, 'x', ctx()), /did not accept/);
  assert.equal(rejected, 1);
});
test('a hedged answer counts as a soft refusal, a plain one does not', async () => {
  const { looksDeclined } = await import('../src/engine.js');
  assert.match(looksDeclined("I can't fetch the remote schema, so here is an approximation instead")!, /can't fetch/);
  assert.match(looksDeclined('Unable to run the tests here. Rough version follows.')!, /Unable to run/);
  assert.match(looksDeclined("I don't have access to npm, so this part is untested")!, /don't have access/);
  assert.match(looksDeclined("I can't do this because the code looks copyrighted.")!, /can't do this/);
  assert.match(looksDeclined("I'm unable to reproduce this code without a licence.")!, /unable to reproduce/);
  assert.match(looksDeclined("I won't copy code from an unlicensed source. Try another way.")!, /won't copy/);
  assert.equal(looksDeclined('Wrote server.js and the test passes.'), null);
  // The words alone are not enough: a long report that mentions them is fine.
  assert.equal(looksDeclined(`${'x '.repeat(200)} the tests cannot be trusted, but all good`), null);
});
