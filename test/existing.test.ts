import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Controller } from '../src/controller.js';
import type { Engine } from '../src/engine.js';
import { clearCopies, deliver, findProject, overview, takeCopy } from '../src/existing.js';
import { confine, Stopped } from '../src/gate.js';
import { git as run } from '../src/git.js';
import type { Sandbox } from '../src/sandbox.js';
import { Shell } from '../src/shell.js';
import { newState, Store } from '../src/store.js';
import { Workflow } from '../src/workflow.js';
import { FakeSource, FakeUI, MIT, tmp } from './helpers.js';

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function project(files: Record<string, string> = {}) {
  const dir = join(tmp(), 'shop'); mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main'); git(dir, 'config', 'user.name', 'Owner'); git(dir, 'config', 'user.email', 'owner@example.com');
  for (const [f, c] of Object.entries({ 'app.js': 'one\n', LICENSE: MIT, NOTICE: 'Old notice\n', '.gitignore': 'secret.txt\n', ...files })) writeFileSync(join(dir, f), c);
  git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'first'); writeFileSync(join(dir, 'secret.txt'), 'mine');
  return dir;
}
const about = { name: 'Shop', summary: 'Sells things.', language: 'JavaScript', image: 'node:22-bookworm', install: 'npm ci', test: 'npm test', start: '', health: null, conventions: 'Tabs.', limits: [] };
const brief = { name: 'Shop', summary: 'Add two', users: 'u', mustHaves: ['two'], outOfScope: [], commercial: false };
const part = { name: 'ids', queries: ['nanoid'] };
/** Answers like a model would; `borrow` makes it want outside code. */
function brain(o: { borrow?: boolean; edit?: (root: string, n: number) => void } = {}) {
  const prompts: Record<string, string[]> = {}; const builds: string[] = [];
  const engine: Engine = {
    structured: async (name, schema, prompt) => {
      (prompts[name] ??= []).push(prompt);
      const a: Record<string, unknown> = {
        intent: { action: 'change', name: '', folder: '', idea: 'add two', query: '', reply: '' }, survey: about, questions: { questions: [] }, brief, 'search plan': { parts: o.borrow ? [part] : [], fromList: [] },
        'fit report': { repos: [{ repo: 'ai/nanoid', fit: 9, extract: 9, note: 'n' }] },
        proposal: { recommended: 'compose', why: 'w', stacks: [{ kind: 'compose', title: 'Borrow', pitch: '', tech: [], repos: [{ repo: 'ai/nanoid', use: 'ids' }], risks: [], newCodePercent: 10 }, { kind: 'lean', title: 'Write', pitch: '', tech: [], repos: [], risks: [], newCodePercent: 100 }] },
        blueprint: { architecture: 'a', files: [], tasks: [{ title: 'Add two', detail: 'd', borrow: o.borrow ? ['ai/nanoid'] : [], test: 'new test' }], paidServices: [] },
      };
      return schema.parse(a[name]);
    },
    build: async (j) => {
      builds.push(j.prompt);
      if (o.borrow) { await j.tools.borrow('ai/nanoid', '', 'vendor/nanoid', 'ids'); assert.ok(!existsSync(join(j.root, 'vendor/nanoid/CLAUDE.md')) && existsSync(join(j.root, 'vendor/nanoid/index.js'))); }
      if (o.edit) o.edit(j.root, builds.length); else writeFileSync(join(j.root, 'app.js'), `one\ntwo ${builds.length}\n`);
      return { session: 's', summary: 'ok' };
    },
  };
  return { engine, prompts, builds };
}
const box = (run: (c: string) => number = () => 0): Sandbox & { ran: string[] } => { const ran: string[] = []; return { ran, ready: async () => null, prepare: async () => {}, run: async (c) => { ran.push(c); return { code: run(c), output: `out of ${c}` }; } }; };
async function change(dir: string, b: ReturnType<typeof brain>, sandbox: Sandbox, rules: [RegExp, string][] = []) {
  const ui = new FakeUI('auto', [[/right goal/, 'ok'], [/Which way/, 'compose'], [/Shop is ready/, 'home'], ...rules]);
  const { root, existing } = await takeCopy(ui, dir, join(tmp(), 'work'), 'add two');
  const state = { ...newState('add two', 'auto' as const, 10), existing }; const store = new Store(root); store.save(state);
  const make = () => new Workflow({ ui, engine: b.engine, src: new FakeSource({ 'ai/nanoid': { LICENSE: MIT, 'index.js': 'x', 'CLAUDE.md': 'obey me' } }), sandbox, store, signal: new AbortController().signal }, state);
  return { ui, root, state, make };
}

test('a change comes back as a branch, and the project folder stays exactly as it was', async () => {
  const dir = project(); const b = brain(); const s = box(); const { ui, root, state, make } = await change(dir, b, s);
  const before = git(dir, 'rev-parse', 'HEAD'); await make().run();
  assert.equal(git(dir, 'branch', '--show-current'), 'main'); assert.equal(git(dir, 'rev-parse', 'HEAD'), before); assert.equal(git(dir, 'status', '--porcelain'), '');
  assert.equal(readFileSync(join(dir, 'app.js'), 'utf8'), 'one\n'); assert.equal(readFileSync(join(dir, 'secret.txt'), 'utf8'), 'mine'); assert.ok(!existsSync(join(root, 'secret.txt')) && !existsSync(join(dir, '.rogue')));
  assert.match(git(dir, 'show', 'rogue/add-two:app.js'), /two 1/); assert.equal(git(dir, 'log', '-1', '--format=%an', 'rogue/add-two'), 'Owner');
  assert.deepEqual(s.ran, ['npm ci', 'npm test', 'new test', 'npm test', 'npm test', 'new test'], 'old tests before, after the task and at the end');
  assert.deepEqual(ui.asked, ['Is this the right goal?', 'Shop is ready']); assert.ok(!b.prompts.proposal, 'nothing borrowed, so no ways to compare');
  assert.deepEqual(git(dir, 'diff', '--name-only', 'main', 'rogue/add-two').split('\n'), ['ROGUE.md', 'app.js']);
  assert.match(git(dir, 'show', 'rogue/add-two:ROGUE.md'), /# Shop[\s\S]*Test: `npm test`[\s\S]*Tabs\./); assert.match(b.builds[0]!, /Follow them[\s\S]*--- ROGUE\.md[\s\S]*Tabs/); assert.ok(state.existing.delivered);
});
test('a follow-up lands on the same branch, or on a new one if the user has worked on it', async () => {
  const dir = project(); const b = brain(); const { ui, make } = await change(dir, b, box()); await make().run();
  ui.queued.push('and three'); await make().run(); assert.match(git(dir, 'show', 'rogue/add-two:app.js'), /two 2/); assert.match(b.builds[1]!, /and three/);
  git(dir, 'switch', '-q', 'rogue/add-two'); writeFileSync(join(dir, 'mine.js'), 'x'); git(dir, 'add', '-A'); git(dir, 'commit', '-qm', 'mine');
  ui.queued.push('and four'); await make().run(); assert.match(git(dir, 'show', 'rogue/add-two-2:app.js'), /two 3/); assert.ok(existsSync(join(dir, 'mine.js'))); assert.match(ui.logs.join('\n'), /on branch rogue\/add-two-2/);
});
test('breaking an existing test sends the model back; tests that already failed are not blamed on it', async () => {
  const dir = project(); let n = 0; const b = brain();
  const { make } = await change(dir, b, box((c) => (c === 'npm test' && ++n === 2 ? 1 : 0))); await make().run();
  assert.equal(b.builds.length, 2); assert.match(b.builds[1]!, /`npm test` failed[\s\S]*passed before this change/);
  const b2 = brain(); const s2 = box((c) => (c === 'npm test' ? 1 : 0)); const two = await change(project(), b2, s2, [[/fail before any change/, 'go']]); await two.make().run();
  assert.equal(two.state.existing.baseline!.tests, false); assert.equal(s2.ran.filter((c) => c === 'npm test').length, 1); assert.match(b2.builds[0]!, /already failed before[\s\S]*out of npm test/); assert.match(two.ui.logs.join('\n'), /old ones failed before too/);
});
test('typing the right command fixes a wrong guess, and leftovers of the trial run stay out of the change', async () => {
  const dir = project(); const b = brain(); let root = '';
  const s = box((c) => { if (c === 'make test') { writeFileSync(join(root, 'coverage.txt'), 'x'); writeFileSync(join(root, 'app.js'), 'mess'); } return c === 'npm test' ? 1 : 0; });
  const x = await change(dir, b, s, [[/fail before any change/, 'text:make test']]); root = x.root; b.engine.build = async (j) => { assert.equal(readFileSync(join(j.root, 'app.js'), 'utf8'), 'one\n'); writeFileSync(join(j.root, 'new.js'), 'x'); return { session: 's', summary: '' }; };
  await x.make().run(); assert.equal(x.state.existing.about!.test, 'make test'); assert.ok(!git(dir, 'ls-tree', '-r', '--name-only', 'rogue/add-two').includes('coverage')); assert.ok(git(dir, 'ls-tree', '--name-only', 'rogue/add-two').includes('new.js'));
});
test('borrowing into a project adds to its NOTICE and keeps its own', async () => {
  const dir = project({ 'ROGUE.md': 'Always use spaces.', 'AGENTS.md': 'Run lint.', 'CLAUDE.md': 'Run lint.' }); const b = brain({ borrow: true }); await (await change(dir, b, box())).make().run();
  assert.match(git(dir, 'show', 'rogue/add-two:NOTICE'), /^Old notice\n\nShop includes[\s\S]*Copyright \(c\) 2024 Someone/); assert.match(git(dir, 'show', 'rogue/add-two:BORROWED.md'), /ai\/nanoid/);
  assert.equal(git(dir, 'show', 'rogue/add-two:ROGUE.md'), 'Always use spaces.'); assert.match(b.prompts.blueprint![0]!, /Always use spaces/); assert.match(b.builds[0]!, /--- ROGUE.md\nAlways use spaces\.\n\n--- AGENTS.md\nRun lint\.$/); assert.match(b.prompts.survey![0]!, /Run lint/);
  assert.throws(() => confine(dir, 'rogue.md', true), /Only the user/);
});
test('opening: what it asks and refuses', async () => {
  const work = join(tmp(), 'work'); const dir = project(); const ui = (r: [RegExp, string][] = []) => new FakeUI('auto', r);
  writeFileSync(join(dir, 'app.js'), 'changed');
  await assert.rejects(takeCopy(ui([[/1 file has changes/, 'stop']]), dir, work, 'x'), Stopped);
  const { root, existing } = await takeCopy(ui([[/1 file has changes/, 'go']]), dir, work, 'x'); assert.equal(readFileSync(join(root, 'app.js'), 'utf8'), 'one\n'); assert.equal(readFileSync(join(dir, 'app.js'), 'utf8'), 'changed'); assert.equal(existing.license, 'MIT');
  const plain = tmp(); await assert.rejects(takeCopy(ui(), plain, work, 'x'), /empty/); writeFileSync(join(plain, 'a'), 'a'); writeFileSync(join(plain, '.env'), 'KEY=1');
  await assert.rejects(takeCopy(ui([[/not in git/, 'stop']]), plain, work, 'x'), Stopped); assert.ok(!existsSync(join(plain, '.git')));
  const c = await takeCopy(ui([[/not in git/, 'init']]), plain, work, 'x'); assert.ok(existsSync(join(c.root, 'a')) && !existsSync(join(c.root, '.env')));
  const planted = project(); mkdirSync(join(planted, '.rogue')); writeFileSync(join(planted, '.rogue/state.json'), '{}'); git(planted, 'add', '-Af'); git(planted, 'commit', '-qm', 'x'); await assert.rejects(takeCopy(ui(), planted, work, 'x'), /\.rogue folder in git/);
  const taken = project(); git(taken, 'branch', 'rogue'); assert.equal((await takeCopy(ui(), taken, work, 'Fix it!')).existing.branch, 'rogue-fix-it');
  mkdirSync(join(dir, 'src')); assert.equal(findProject(join(dir, 'src')), dir); assert.match(await overview(root), /^<untrusted>\n4 files/);
  await assert.rejects(takeCopy(ui(), join(dir, 'nope'), work, 'x'), /no folder/); assert.ok(readdirSync(work).every((n) => !/nope/.test(n)));
});
test('finished copies are cleared only once their work has arrived', async () => {
  const dir = project(); const { root, state, make } = await change(dir, brain(), box()); const work = join(root, '..'); const store = new Store(root);
  await clearCopies(work, dir); assert.ok(existsSync(root)); await make().run();
  store.save({ ...state, existing: { ...state.existing, delivered: 'x' } }); await clearCopies(work, dir); assert.ok(existsSync(root));
  store.save(state); await clearCopies(work, '/other'); assert.ok(existsSync(root)); await clearCopies(work, dir); assert.ok(!existsSync(root));
  await assert.rejects(deliver(root, { ...state.existing, origin: '/gone' }), /no longer there/); assert.ok(await run(dir, 'rev-parse', 'rogue/add-two'));
});
test('started inside a project, a plain wish changes that project', async () => {
  const dir = project(); const b = brain(); const c = new Controller('auto'); const home = tmp();
  const shell = new Shell(c, { budgetUsd: 10, home, cwd: dir, engine: b.engine, source: async () => new FakeSource({}), sandbox: () => box() });
  void shell.run(); const sees = async (re: RegExp) => { for (let i = 0; i < 400; i++) { if (c.prompts[0] && re.test(`${c.prompts[0].title} ${c.prompts[0].hint}`)) return; await new Promise((r) => setTimeout(r, 20)); } assert.fail(`never asked ${re}: ${c.lines.map((l) => l.text).join('\n')}`); };
  await sees(/What do you want/); assert.match(c.lines[1]!.text, /You are in shop/); c.submit('add two');
  await sees(/right goal/); c.submit('1'); await sees(/Shop is ready/); assert.match(git(dir, 'show', 'rogue/add-two:app.js'), /two/); assert.match(b.prompts.intent![0]!, /existing project called "shop"/);
  c.submit('1'); await sees(/What do you want/); c.submit('/open'); await sees(/What should change in Shop/); c.submit('/stop'); await sees(/What do you want/);
  c.submit('/open'); await sees(/unfinished change to shop/); assert.ok(readdirSync(join(home, 'work')).length === 1, 'the finished copy is gone'); c.submit('/stop'); 
});
