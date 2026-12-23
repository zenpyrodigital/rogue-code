import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DemoEngine } from '../src/demo.js';
import { BudgetError, type Engine } from '../src/engine.js';
import type { Sandbox } from '../src/sandbox.js';
import { newState, Store } from '../src/store.js';
import type { Mode } from '../src/types.js';
import { checkProposal, Stopped, Workflow } from '../src/workflow.js';
import { FakeSource, FakeUI, GPL, MIT, stateWith, tmp } from './helpers.js';

const source = () => new FakeSource({ 'big/shortener': { LICENSE: GPL }, 'ai/nanoid': { LICENSE: MIT, 'url-alphabet/index.js': 'export const urlAlphabet = "x"' } });
const passing: Sandbox = { ready: async () => null, prepare: async () => {}, run: async () => ({ code: 0, output: '' }) };
const RULES: [RegExp, string][] = [[/Who will/, 'Me'], [/sold/, 'No'], [/right goal/, 'ok'], [/Which stack/, 'compose']];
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
  assert.match(readFileSync(join(store.root, 'BORROWED.md'), 'utf8'), /ai\/nanoid[\s\S]*vendor\/url-alphabet\.js.*MIT.*as is/);
  assert.match(readFileSync(join(store.root, 'NOTICE'), 'utf8'), /Copyright \(c\) 2024 Someone/);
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
test('the spend limit asks before going on', async () => {
  const demo = new DemoEngine(); let hit = false;
  const engine: Engine = { build: demo.build.bind(demo), structured: async (n, s, p, c) => { if (!hit) { hit = true; c.spent(10); throw new BudgetError(); } return demo.structured(n, s, p, c); } };
  const { state, ui, make } = setup('auto', [...RULES, [/Spend limit/, 'go']], passing, engine);
  await make().run();
  assert.equal(state.budgetUsd, 15); assert.ok(ui.asked.some((a) => /Spend limit/.test(a)));
});
test('proposals may not use unvetted or blocked repos', () => {
  const s = stateWith('a/b');
  assert.equal(checkProposal(s.proposal!, s.vetted!), null);
  assert.match(checkProposal(s.proposal!, [])!, /not vetted/);
  assert.match(checkProposal(s.proposal!, [{ ...s.vetted![0]!, license: { id: 'none', tier: 'blocked' } }])!, /cannot be borrowed/);
});
