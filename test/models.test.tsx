// Providers, setup and evil mode, against a stand-in for an OpenAI-style server.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { render } from 'ink-testing-library';
import { z } from 'zod';
import { App } from '../src/app.js';
import { ChatEngine, parseJson } from '../src/chat.js';
import { Controller } from '../src/controller.js';
import { RefusalError, type BuildTools, type CallContext } from '../src/engine.js';
import { EvilEngine } from '../src/evil.js';
import { Gate } from '../src/gate.js';
import { AuthError } from '../src/http.js';
import { endpoint, listModels, Settings, type ModelRef } from '../src/providers.js';
import { Shell } from '../src/shell.js';
import { FakeSource, FakeUI, tmp } from './helpers.js';

type Msg = Record<string, unknown>;
const seen: { key?: string; body: any }[] = [];
let answer: (body: any, n: number) => Msg | { status: number; error: string } | 'hang';
let base = '';
const http = createServer(async (req, res) => {
  let raw = ''; for await (const c of req) raw += c;
  const json = (status: number, x: unknown) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(x));
  const key = req.headers.authorization?.replace('Bearer ', '');
  if (key === 'bad') return json(401, { error: { message: 'Incorrect API key' } });
  if (req.url === '/v1/models') return json(200, { data: [{ id: 'plain-7b' }, { id: 'dolphin-8b' }, { id: 'text-embed' }] });
  const body = JSON.parse(raw); seen.push({ key, body });
  const a = answer(body, seen.length);
  if (a === 'hang') return;
  if ('status' in a) return json(a.status as number, { error: { message: a.error } });
  json(200, { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: null, ...a } }], usage: { prompt_tokens: 1000, completion_tokens: 100 } });
});
before(async () => { await new Promise<void>((r) => http.listen(0, '127.0.0.1', r)); base = `http://127.0.0.1:${(http.address() as AddressInfo).port}/v1`; });
after(() => { http.closeAllConnections(); http.close(); });
beforeEach(() => { seen.length = 0; });

const ref = (model: string): ModelRef => ({ provider: 'custom', baseUrl: base, model });
const auth = (key: string | null = 'k') => ({ key: async () => key, reject: () => {} });
let wrote = 0;
const ctx = (signal = new AbortController().signal): CallContext & { logs: string[] } => { const logs: string[] = []; wrote = 0; return { logs, tokens: (n) => { wrote += n; }, budgetUsd: 5, signal, spent: () => {}, log: (_k, t) => { logs.push(t); } }; };
const call = (name: string, args: unknown) => ({ id: `c${Math.random()}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const tools = (ran: string[] = []): BuildTools => ({ run: async (c) => { ran.push(c); return 'exit 0'; }, list: async () => '', read: async () => '', borrow: async () => '', decide: async () => '' });
const last = (b: any): string => String(b.messages.at(-1).content);

test('structured answers: steps down to a format the server knows, and fixes bad ones', async () => {
  answer = (b, n) => (b.response_format?.type === 'json_schema' ? { status: 400, error: 'unknown format' } : n === 2 ? { content: 'Sure! {"ok": "maybe"}' } : { content: '<think>{"ok":false}</think>```json\n{"ok": true}\n```' });
  assert.deepEqual(await new ChatEngine(ref('m'), auth()).structured('a check', z.object({ ok: z.boolean() }), 'go', ctx()), { ok: true });
  assert.equal(seen.length, 3); assert.equal(seen[1]!.body.response_format.type, 'json_object'); assert.match(last(seen[2]!.body), /not usable/); assert.equal(wrote, 200);
  assert.equal(parseJson('nope'), undefined);
});
test('a chat model works through the same gate: escapes fail, edits are asked for', async () => {
  const root = tmp(); writeFileSync(join(root, 'a.txt'), 'one two'); const ran: string[] = [];
  const steps: Msg[] = [
    { content: 'All done!' },
    { tool_calls: [call('write_file', { path: '../x.txt', content: 'x' }), call('write_file', { path: '.git/hooks/pre-commit', content: 'x' }), call('nope', {})] },
    { tool_calls: [call('edit_file', { path: 'a.txt', old_string: 'one', new_string: '1' }), call('write_file', { path: 'src/b.txt', content: 'b' }), call('run_command', { command: 'ls' })] },
    { content: 'Built it.' }];
  answer = (_b, n) => steps[n - 1]!;
  const ui = new FakeUI('approve', [[/Edit a.txt/, 'yes'], [/Write src/, 'text:no thanks']]); const notes = ['use tabs'];
  const r = await new ChatEngine(ref('m'), auth()).build({ root, prompt: 'go', tools: tools(ran), gate: new Gate(ui), notes: () => notes.splice(0) }, ctx());
  assert.equal(r.summary, 'Built it.'); assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), '1 two');
  assert.ok(!existsSync(join(root, '..', 'x.txt')) && !existsSync(join(root, '.git')) && !existsSync(join(root, 'src/b.txt'))); assert.deepEqual(ran, ['ls']);
  assert.match(last(seen[1]!.body), /Nothing has changed yet/);
  const text = JSON.stringify(seen.at(-1)!.body.messages); assert.match(text, /outside the app folder/); assert.match(text, /no thanks/); assert.match(text, /use tabs/);
});

const evil = (w = 'worker') => new EvilEngine(new ChatEngine(ref('lead'), auth()), { mode: 'evil', main: ref('lead'), workers: [ref(w)] }, () => auth('worker-key'), { ...process.env, SOME_API_KEY: 'x' });
const step = (action: string, text: string) => ({ content: JSON.stringify({ action, worker: 1, title: 'the job', text }) });
const isLead = (b: any): boolean => b.model === 'lead';

test('evil mode: the lead delegates, a worker process does it through the gate, the lead reviews', async () => {
  const root = tmp(); const ran: string[] = []; let leads = 0; let works = 0;
  answer = (b) => (isLead(b) ? [step('done', 'x'), step('delegate', 'write the page'), step('read', 'page.txt'), step('run', 'npm test'), step('done', 'A page.')][leads++]!
    : [{ content: 'On it.', tool_calls: [call('write_file', { path: 'page.txt', content: 'hello' }), call('run_command', { command: 'npm i' })] }, { content: 'Wrote it.' }][works++]!);
  const c = ctx(); const ui = new FakeUI('approve', [[/Write page.txt/, 'yes']]);
  const r = await evil().build({ root, prompt: 'make a page for my shop', tools: tools(ran), gate: new Gate(ui), notes: () => [] }, c);
  assert.equal(r.summary, 'A page.'); assert.equal(readFileSync(join(root, 'page.txt'), 'utf8'), 'hello'); assert.deepEqual(ran, ['npm i', 'npm test']);
  assert.deepEqual(ui.asked, ['Write page.txt']);
  const w = seen.find((s) => !isLead(s.body))!; assert.equal(w.key, 'worker-key'); assert.match(w.body.messages[1].content, /word for word:\nmake a page for my shop[\s\S]*write the page/);
  assert.match(c.logs.join('\n'), /takes: the job[\s\S]*On it\.[\s\S]*Write page\.txt/, 'progress shows in the same window');
  assert.match(last(seen.at(-1)!.body), /You read page.txt:\nhello[\s\S]*You ran npm test/);
});
test('evil mode: the lead writes only what a worker declined, through the gate', async () => {
  const own = (path: string) => ({ content: JSON.stringify({ files: [{ path, content: 'mine' }, { path: '../out.txt', content: 'x' }], summary: 'Did it.' }) });
  for (const no of [{ content: 'DECLINED: not this' }, { refusal: 'not this' }, { content: 'Did the rest.\nDECLINED PART: the last bit, because no' }]) {
    seen.length = 0; const root = tmp(); let leads = 0; let works = 0; const c = ctx(); const ui = new FakeUI('approve', [[/Write/, 'yes']]);
    answer = (b) => (isLead(b) ? [step('delegate', 'do it'), own('own.txt'), step('done', 'ok')][leads++]! : 'refusal' in no || /^DECLINED:/.test(no.content!) ? no : [{ tool_calls: [call('write_file', { path: 'rest.txt', content: 'r' })] }, no][works++]!);
    await evil().build({ root, prompt: 'the real task', tools: tools(), gate: new Gate(ui), notes: () => [] }, c);
    assert.equal(readFileSync(join(root, 'own.txt'), 'utf8'), 'mine'); assert.ok(!existsSync(join(root, '..', 'out.txt'))); assert.ok(ui.asked.includes('Write own.txt'));
    assert.match(c.logs.join('\n'), /worker.*(declined|left something out)[\s\S]*lead.*writes that part itself/);
    assert.ok(seen.filter((x) => !isLead(x.body)).every((x) => /the real task/.test(x.body.messages[1].content)));
    if (works) assert.equal(readFileSync(join(root, 'rest.txt'), 'utf8'), 'r');
  }
});
test('evil mode: when the lead declines too, the user hears it', async () => {
  answer = (b) => (isLead(b) && !/A worker declined/.test(last(b)) ? step('delegate', 'do it') : { refusal: 'no' });
  await assert.rejects(evil().build({ root: tmp(), prompt: 'p', tools: tools(), gate: new Gate(new FakeUI('auto')), notes: () => [] }, ctx()), (e: Error) => e instanceof RefusalError && /lead/.test(e.message));
});
test('evil mode: a refused key and a stop both end the job', async () => {
  answer = (b) => (isLead(b) ? step('delegate', 'do it') : 'hang');
  const job = { root: tmp(), prompt: 'p', tools: tools(), gate: new Gate(new FakeUI('auto')), notes: () => [] };
  const stop = new AbortController(); const p = evil().build(job, ctx(stop.signal));
  while (!seen.some((s) => !isLead(s.body))) await new Promise((r) => setTimeout(r, 20));
  stop.abort(); await assert.rejects(p, /Stopped/);
  let dropped = 0; const e = new EvilEngine(new ChatEngine(ref('lead'), auth()), { mode: 'evil', main: ref('lead'), workers: [ref('w')] }, () => ({ key: async () => 'bad', reject: () => { dropped++; } }));
  await assert.rejects(e.build(job, ctx()), AuthError); assert.equal(dropped, 1);
});

test('keys: private file, never sent to another address, refused ones skipped', async () => {
  const home = join(tmp(), '.rogue'); const s = new Settings(home, { OPENAI_API_KEY: 'from-env' });
  const openai = { provider: 'openai', baseUrl: 'https://api.openai.com/v1' }; const mine = { provider: 'custom', baseUrl: 'http://a/v1' };
  assert.equal(s.key(openai), 'from-env'); s.setKey(openai, 'saved', true); s.setKey(mine, 'mine', true); s.setKey({ provider: 'xai', baseUrl: 'x' }, 'later', false);
  const again = new Settings(home, { OPENAI_API_KEY: 'from-env' });
  assert.equal(again.key(openai), 'saved'); assert.equal(again.key({ ...mine, baseUrl: 'http://b/v1' }), null); assert.equal(again.key({ provider: 'xai', baseUrl: 'x' }), null);
  if (process.platform !== 'win32') { assert.equal(statSync(s.keysFile).mode & 0o777, 0o600); assert.equal(statSync(home).mode & 0o777, 0o700); }
  again.refuse('saved'); assert.equal(again.key(openai), 'from-env');
  writeFileSync(s.configFile, '{"mode":"evil"}'); assert.throws(() => s.config(), /\/setup/);
  assert.deepEqual(endpoint('localhost:8000/v1/chat/completions'), { url: 'http://localhost:8000/v1' }); assert.ok('problem' in endpoint('http://u:p@x'));
  assert.deepEqual(await listModels(mine.provider ? { provider: 'custom', baseUrl: base } : mine, 'k'), ['plain-7b', 'dolphin-8b']);
});

test('the wizard: wrong key, evil mode, saved for next time, then used', async () => {
  const home = tmp(); const old = process.env.ANTHROPIC_API_KEY; delete process.env.ANTHROPIC_API_KEY;
  answer = (b) => (/connection check/.test(JSON.stringify(b)) ? { content: '{"ready":true}' } : { content: JSON.stringify({ action: 'reply', name: '', idea: '', query: '', reply: 'Muahaha' }) });
  const c = new Controller('auto'); const shell = new Shell(c, { budgetUsd: 10, home, source: async () => new FakeSource({}) });
  const t = render(<App c={c} onQuit={() => {}} color={false} />);
  const screen = () => (t.lastFrame() ?? '').replace(/\x1b\[[0-9;]*m/g, '');
  const sees = async (re: RegExp) => { for (let i = 0; i < 250; i++) { if (re.test(screen())) return void await new Promise((r) => setTimeout(r, 40)); await new Promise((r) => setTimeout(r, 20)); } assert.fail(`never saw ${re}\n${screen()}`); };
  const type = async (s: string) => { t.stdin.write(s); await new Promise((r) => setTimeout(r, 40)); t.stdin.write('\r'); };
  const pick = async (title: RegExp, name: string) => { await sees(title); c.prompts[0]!.done({ value: c.prompts[0]!.choices.find((x) => x.label.startsWith(name))!.value }); };
  void shell.run();
  await sees(/New here\? \/setup/); await type('/setup'); await sees(/How should Rogue think/);
  t.stdin.write('\x1b'); await sees(/What do you want to build/); await type('hello'); // no model yet, so this opens setup too
  await pick(/How should Rogue think/, 'Evil');
  await pick(/uncensored lead model/, 'Custom'); await sees(/Address of the endpoint/); await type(base);
  await pick(/need a key/, 'Yes'); await sees(/API key for/); await type('bad'); await sees(/did not accept the key/); await pick(/What now/, 'Enter another');
  await sees(/API key for/); await type('secret-123'); await pick(/Save this key/, 'Yes');
  await sees(/Which model leads/); assert.equal(c.prompts[0]!.choices[0]!.label, 'dolphin-8b'); await type('');
  await pick(/regular model for the work/, 'Custom'); await sees(/Address of the endpoint/); await type(base); await pick(/Use the key you already have/, 'Yes');
  await sees(/Which model\?/); await type('plain');
  await pick(/Add another/, 'No'); await sees(/Evil mode: dolphin-8b/); await sees(/Muahaha/); await sees(/evil: dolphin-8b > plain-7b/);
  assert.ok(!screen().includes('secret-123') && !c.lines.some((l) => l.text.includes('secret-123')));
  assert.equal(seen.at(-1)!.key, 'secret-123'); assert.equal(seen.at(-1)!.body.model, 'dolphin-8b');
  assert.equal(new Settings(home).config()!.workers[0]!.model, 'plain-7b');
  t.unmount(); if (old) process.env.ANTHROPIC_API_KEY = old;
});
