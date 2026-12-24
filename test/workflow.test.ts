import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DemoEngine } from '../src/demo.js';
import { BudgetError, type Engine } from '../src/engine.js';
import type { Sandbox } from '../src/sandbox.js';
import { newState, Store } from '../src/store.js';
import type { Mode } from '../src/types.js';
import { Stopped } from '../src/gate.js';
import { Library } from '../src/library.js';
import { briefFailure, checkProposal, checkTaskTests, normalizeCommand, Workflow } from '../src/workflow.js';
import { FakeSource, FakeUI, GPL, MIT, stateWith, tmp } from './helpers.js';

const source = () => new FakeSource({ 'big/shortener': { LICENSE: GPL }, 'ai/nanoid': { LICENSE: MIT, 'url-alphabet/index.js': 'export const urlAlphabet = "x"' } });
const passing: Sandbox = { ready: async () => null, prepare: async () => {}, run: async () => ({ code: 0, output: '' }) };
const RULES: [RegExp, string][] = [[/Who will/, 'Me'], [/sold/, 'No'], [/right goal/, 'ok'], [/Which stack/, 'compose'], [/Links is ready$/, 'home']];
function setup(mode: Mode, rules = RULES, sandbox = passing, engine: Engine = new DemoEngine()) {
  const store = new Store(tmp()); const state = newState('links', mode, 10); store.create(state);
  const ui = new FakeUI(mode, rules);
  const make = (s = state, u = ui) => new Workflow({ ui: u, engine, src: source(), sandbox, store, signal: new AbortController().signal }, s);
  return { store, state, ui, make };
}

test('auto mode: idea to finished app, asking only about goal and stack', async () => {
  const { store, state, ui, make } = setup('auto');
  await make().run();
  assert.equal(state.step, 'done');
  assert.equal(ui.asked.length, 4);
  assert.equal(readFileSync(join(store.root, 'vendor/url-alphabet.js'), 'utf8'), 'export const urlAlphabet = "x"');
  assert.ok(!existsSync(join(store.root, 'BORROWED.md')) && !existsSync(join(store.root, 'NOTICE')), 'nothing is written for credits');
});
test('plan mode writes no app code until the user leaves it', async () => {
  const { store, state, make } = setup('plan', [...RULES, [/Vet them/, 'ok'], [/Use these/, 'ok'], [/Build this/, 'ok'], [/How should Rogue build/, 'stop']]);
  await assert.rejects(make().run(), Stopped);
  assert.equal(state.step, 'build');
  assert.ok(existsSync(join(store.root, '.rogue/5-blueprint.md')) && !existsSync(join(store.root, 'package.json')));
});
test('resume after a crash mid-task undoes the task and its credits', async () => {
  const crash: Sandbox = { ready: async () => null, prepare: async () => {}, run: async (c) => { if (c === 'npm test') throw new Error('crash'); return { code: 0, output: '' }; } };
  const { store, make } = setup('auto', RULES, crash);
  await assert.rejects(make().run(), /crash/);
  const saved = store.load();
  assert.equal(saved.borrowed.length, 1); assert.ok(saved.taskBase);
  const ui = new FakeUI('auto', [[/half done/, 'undo'], [/still fails|./, 'stop']]);
  await assert.rejects(make(saved, ui).run(), /crash/);
  assert.equal(saved.borrowed.length, 1, 'credited once, not twice');
  assert.equal(saved.tasks[0]!.status, 'done');
});
test('repeated test failures stop auto mode, and skipping rolls back', async () => {
  const bad: Sandbox = { ready: async () => null, prepare: async () => {}, run: async (c) => ({ code: c === 'npm test' ? 1 : 0, output: 'boom' }) };
  const { store, state, ui, make } = setup('auto', [...RULES, [/still fails after 3/, 'skip']], bad);
  const demo = new DemoEngine(); let builds = 0;
  const engine: Engine = { structured: demo.structured.bind(demo), build: async (j, c) => { if (/^The test/.test(j.prompt)) { builds++; writeFileSync(join(j.root, 'junk'), ''); return { session: 'd', summary: '' }; } return demo.build(j, c); } };
  const wf = new Workflow({ ui, engine, src: source(), sandbox: bad, store, signal: new AbortController().signal }, state);
  await wf.run(); void make;
  assert.equal(builds, 2);
  assert.equal(state.tasks[1]!.status, 'skipped');
  assert.ok(!existsSync(join(store.root, 'server.js')) && !existsSync(join(store.root, 'junk')));
  assert.equal(state.borrowed.length, 0);
});
test('a hook of your own runs after a task that passed', async () => {
  const ran: string[] = [];
  const box: Sandbox = { ready: async () => null, prepare: async () => {}, run: async (c) => { ran.push(c); return { code: 0, output: 'ok' }; } };
  process.env.ROGUE_AFTER_TASK = 'npm run lint';
  try {
    const { make } = setup('auto', RULES, box);
    await make().run();
    assert.ok(ran.includes('npm run lint'));
    assert.ok(ran.indexOf('npm run lint') > ran.indexOf('npm pkg get name'), 'after the task passed');
  } finally { delete process.env.ROGUE_AFTER_TASK; }
});
test('the spend limit asks before going on', async () => {
  const demo = new DemoEngine(); let hit = false;
  const engine: Engine = { build: demo.build.bind(demo), structured: async (n, s, p, c) => { if (!hit) { hit = true; c.spent(10); throw new BudgetError(); } return demo.structured(n, s, p, c); } };
  const { state, ui, make } = setup('auto', [...RULES, [/Spend limit/, 'go']], passing, engine);
  await make().run();
  assert.equal(state.budgetUsd, 15); assert.ok(ui.asked.some((a) => /Spend limit/.test(a)));
});
test('task test commands strip /app, reject malformed node -e, and show the real error', () => {
  assert.equal(normalizeCommand('cd /app && node --test test/game.test.mjs'), 'node --test test/game.test.mjs');
  assert.equal(normalizeCommand("cd /app && node -e \"import('./a.js')\""), "node -e \"import('./a.js')\"");
  assert.equal(normalizeCommand("node -e \"fs.readFileSync('/app/index.html')\""), "node -e \"fs.readFileSync('index.html')\"");
  assert.equal(normalizeCommand('npm test && cd /app && node --test'), 'npm test && node --test');

  const bad = checkTaskTests([{ test: 'cd /app && node -e "import(\'./src/game.js\').then(g=>{console.log(\'ok\')"' }]);
  assert.equal(bad.length, 1);
  assert.match(bad[0]!, /Task 1: node -e has invalid JavaScript/);
  assert.deepEqual(checkTaskTests([{ test: 'node -e "console.log(1)"' }]), []);
  assert.match(briefFailure('[eval]:1\nfoo\nSyntaxError: Unexpected end of input\n    at makeContextifyScript\n    at evalTypeScript\n    at eval_string\n'), /SyntaxError: Unexpected end of input/);
});

test('blueprint retries malformed inline test commands and normalizes the accepted plan', async () => {
  const demo = new DemoEngine();
  const prompts: string[] = [];
  let bpCalls = 0;
  const engine: Engine = {
    scripted: true,
    structured: async (name, schema, prompt, ctx) => {
      if (name === 'blueprint') {
        bpCalls++;
        if (bpCalls === 1) return schema.parse({
          architecture: 'One file.', image: 'node:22-bookworm', files: [{ path: 'a.js', purpose: 'x' }],
          tasks: [{ title: 'Build', detail: 'Write a.js.', borrow: [], test: 'cd /app && node -e "import(\'./a.js\').then(a=>{console.log(a)"' }],
          start: 'node a.js', health: { port: 1, path: '/' }, paidServices: [],
        });
        prompts.push(prompt);
        return schema.parse({
          architecture: 'One file.', image: 'node:22-bookworm', files: [{ path: 'a.js', purpose: 'x' }],
          tasks: [{ title: 'Build', detail: 'Write a.js.', borrow: [], test: 'cd /app && node -e "console.log(1)"' }],
          start: 'node a.js', health: { port: 1, path: '/' }, paidServices: [],
        });
      }
      return demo.structured(name, schema, prompt, ctx);
    },
    build: (job, ctx) => demo.build(job, ctx),
  };
  const { state, make } = setup('auto', RULES, passing, engine);
  await make().run();
  assert.equal(bpCalls, 2);
  assert.match(prompts[0]!, /invalid task test commands/);
  assert.equal(state.blueprint!.tasks[0]!.test, 'node -e "console.log(1)"');
  assert.equal(state.step, 'done');
});

test('proposals may not use unvetted repos', () => {
  const s = stateWith('a/b');
  assert.equal(checkProposal(s.proposal!, s.vetted!), null);
  assert.match(checkProposal(s.proposal!, [])!, /not vetted/);
});
test('typed text steers: changes at a checkpoint, notes while working, and additions when done', async () => {
  const demo = new DemoEngine(); const prompts: Record<string, string[]> = {}; const builds: string[] = [];
  const engine: Engine = {
    structured: async (n, s, p, c) => { (prompts[n] ??= []).push(p); if (n === 'questions') ui.queued.push('keep it tiny'); return demo.structured(n, s, p, c); },
    build: async (j, c) => { builds.push(j.prompt); return /^Task 3/.test(j.prompt) ? { session: 's', summary: '' } : demo.build(j, c); },
  };
  let goals = 0; let done = 0;
  const { store, state } = setup('auto');
  const ui = new FakeUI('auto', RULES);
  const pick = ui.pick.bind(ui);
  ui.pick = (async (t: string, c: any) => (/right goal/.test(t) && goals++ === 0 ? { text: 'call it Zip' } : /is ready/.test(t) ? (done++ === 0 ? { text: 'add QR codes' } : { value: 'home' }) : pick(t, c))) as typeof ui.pick;
  await new Workflow({ ui, engine, src: source(), sandbox: passing, store, signal: new AbortController().signal }, state).run();
  assert.match(prompts.brief![0]!, /keep it tiny/);
  assert.match(prompts.brief![1]!, /call it Zip/);
  assert.equal(state.tasks.length, 3); assert.equal(state.tasks[2]!.status, 'done');
  assert.ok(builds.some((b) => /^Task 3\/3: add QR codes/.test(b))); assert.equal(state.step, 'done');
});
test('the list: scouting uses it, building adds to it, and it can be edited', async () => {
  const lib = new Library(tmp()); const src = source(); src.repos['my/fav'] = { LICENSE: MIT };
  const logs: string[] = [];
  assert.equal((await lib.check(src, ['my/fav', 'gone/repo'], (s) => logs.push(s))).length, 1);
  assert.match(logs[0]!, /gone\/repo/); assert.deepEqual(lib.all().map((s) => s.repo), ['my/fav']);
  const demo = new DemoEngine(); let seen = '';
  const engine: Engine = { build: demo.build.bind(demo), structured: async (n, s, p, c) => { const r = await demo.structured(n, s, p, c) as any; if (n === 'search plan') { seen = p; r.fromList = ['my/fav', 'made/up']; } return r; } };
  const { store, state } = setup('auto');
  await new Workflow({ ui: new FakeUI('auto', RULES), engine, src, sandbox: passing, store, library: lib, signal: new AbortController().signal }, state).run();
  assert.match(seen, /my\/fav/); assert.equal(state.candidates!.filter((c) => c.repo === 'my/fav').length, 1); assert.ok(!state.candidates!.some((c) => c.repo === 'made/up'));
  assert.deepEqual(lib.all().map((s) => s.repo), ['ai/nanoid', 'my/fav']);
  assert.ok(lib.remove('MY/FAV') && !lib.remove('my/fav'));
});
