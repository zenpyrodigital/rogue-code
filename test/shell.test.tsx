import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { render } from 'ink-testing-library';
import { App } from '../src/app.js';
import { draft, insert, pasted, press, type Draft } from '../src/compose.js';
import { Controller } from '../src/controller.js';
import { DemoEngine } from '../src/demo.js';
import type { Engine } from '../src/engine.js';
import { Library, repoName } from '../src/library.js';
import { Settings } from '../src/providers.js';
import { Stopped } from '../src/gate.js';
import { Store } from '../src/store.js';
import { Shell } from '../src/shell.js';
import { FakeSource, GPL, MIT, tmp } from './helpers.js';

test('typing: cursor, words, lines and paste', () => {
  const go = (d: Draft, ...keys: [string, object?][]) => keys.reduce((x, [ch, k]) => press(x, ch, k ?? {}) as Draft, d);
  assert.equal(go(draft('ab'), ['', { leftArrow: true }], ['X']).v, 'aXb');
  assert.equal(go(draft('one two'), ['w', { ctrl: true }]).v, 'one ');
  assert.equal(go(draft('a\nbc'), ['u', { ctrl: true }]).v, 'a\n');
  assert.equal(go(draft('a'), ['', { return: true, shift: true }], ['b']).v, 'a\nb');
  assert.equal(go(draft('a\\'), ['', { return: true }]).v, 'a\n');
  assert.equal(press(draft('a'), '', { return: true }), 'send');
  assert.equal(insert(draft('x'), pasted('a\r\nb\x1b')).v, 'xa\nb');
  assert.equal(repoName('https://github.com/ai/nanoid.git'), 'ai/nanoid'); assert.equal(repoName('nanoid'), null);
});

function open(engine: Engine) {
  const dir = tmp(); const home = tmp(); const c = new Controller('auto');
  const src = new FakeSource({ 'big/shortener': { LICENSE: GPL }, 'ai/nanoid': { LICENSE: MIT, 'url-alphabet/index.js': 'x' } });
  const shell = new Shell(c, { budgetUsd: 10, dir: join(dir, 'app'), home, engine, source: async () => src, sandbox: () => ({ ready: async () => null, prepare: async () => {}, run: async () => ({ code: 0, output: '' }) }) });
  const t = render(<App c={c} onQuit={() => {}} color={false} />);
  const screen = () => (t.lastFrame() ?? '').replace(/\x1b\[[0-9;]*m/g, '');
  const sees = async (re: RegExp) => { for (let i = 0; i < 250; i++) { if (re.test(screen())) return void await new Promise((r) => setTimeout(r, 40)); await new Promise((r) => setTimeout(r, 20)); } assert.fail(`never saw ${re}\n${screen()}`); };
  const type = async (text: string) => { t.stdin.write(text); await new Promise((r) => setTimeout(r, 50)); t.stdin.write('\r'); await new Promise((r) => setTimeout(r, 50)); };
  return { shell, c, t, sees, type, home, app: join(dir, 'app') };
}

test('from the opening box to a finished app, by typing', async () => {
  const demo = new DemoEngine(); const intents: string[] = []; const answers: string[] = [];
  const engine: Engine = { build: demo.build.bind(demo), structured: async (n, s, p, x) => {
    if (n === 'intent') { intents.push(p); return s.parse(/User: hi$/.test(p) ? { action: 'reply', name: '', idea: '', query: '', reply: 'Hello! What shall we build?' } : { action: 'build', name: 'Zip', idea: 'a link shortener', query: '', reply: '' }); }
    if (n === 'brief') answers.push(p);
    return demo.structured(n, s, p, x);
  } };
  const { shell, sees, type, app, t, home, c } = open(engine);
  void shell.run();
  await sees(/What do you want to build\?/);
  await type('hi'); await sees(/Hello! What shall we build/); assert.ok(!existsSync(app), 'small talk makes no folder');
  await type('a link shortener'); await sees(/Who will use it\?/);
  await type('only 3 friends'); await sees(/sold or used/);
  await type('2'); await sees(/right goal/);
  assert.match(answers[0]!, /A: only 3 friends[\s\S]*A: No/);
  await type(''); await sees(/Which stack/);
  await type('1'); await sees(/Short Links is ready/);
  assert.ok(existsSync(join(app, 'server.js'))); assert.deepEqual(new Library(home).all().map((s) => s.repo), ['ai/nanoid']);
  await type(''); await sees(/What do you want to build\?/);
  await type('/resume'); await sees(/Which project/); await type('1'); await sees(/is ready/);
  await type('/stop'); await sees(/What do you want to build\?/);
  assert.equal(c.state, null); t.unmount();
});
test('commands: suggestions, the list, unknown ones, and leaving midway', async () => {
  const { shell, sees, type, t, home } = open(new DemoEngine());
  void shell.run();
  await sees(/What do you want/);
  t.stdin.write('/li'); await sees(/\/list\s+Show your list/); t.stdin.write('\r'); await sees(/list is empty/);
  await type('/add big/shortener'); await sees(/big\/shortener is on your list/);
  await type('/add nope'); await sees(/Give a GitHub project/);
  await type('/refresh'); await sees(/Updated 1 of 1/);
  await type('/remove big/shortener'); await sees(/off your list/); assert.equal(new Library(home).all().length, 0);
  t.stdin.write('/budget 4\r'); await sees(/now \$4\.00/);
  await type('/wat'); await sees(/no \/wat here/);
  await type('/budget 3'); await sees(/now \$3\.00/);
  await type('/demo'); await sees(/Who will use it/); await type('/stop'); await sees(/Saved\./);
  await sees(/What do you want to build/); t.unmount();
});
test('Esc keeps you in the project and takes the next instruction', async () => {
  const demo = new DemoEngine(); let hung = false;
  const engine: Engine = {
    structured: async (n, s, p, x) => {
      if (n === 'intent') return s.parse({ action: 'build', name: 'Z', idea: 'z', query: '', reply: '' });
      // Hang on the first real step, so Esc has something to interrupt.
      if (!hung) { hung = true; await new Promise((_, no) => { x.signal.addEventListener('abort', () => no(new Stopped()), { once: true }); }); }
      return demo.structured(n, s, p, x);
    },
    build: demo.build.bind(demo),
  };
  const { c, shell, sees, type, t } = open(engine);
  void shell.run('z');
  await sees(/Esc to interrupt/);
  t.stdin.write('\x1b');
  await sees(/Interrupted/);
  c.prompts[0]!.done({ value: 'stop' });
  // Still here: no /resume, and the box has a place for the next instruction.
  await sees(/still in this project/);
  await sees(/What next\?/);
  await type('/stop');
  await sees(/Saved|What do you want to build/);
  t.unmount();
});
test('/model offers what was used before and switches to it', async () => {
  const { c, sees, type, t, home, shell } = open(new DemoEngine());
  const s = new Settings(home, {});
  s.save({ mode: 'single', auth: 'api-key', main: { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5' }, workers: [] });
  s.remember({ provider: 'custom', baseUrl: 'http://127.0.0.1:9/v1', model: 'dolphin-8b' });
  s.remember({ provider: 'openrouter', baseUrl: 'https://openrouter.ai/api/v1', model: 'z-ai/glm' });
  void shell.run();
  await sees(/What do you want/);
  await type('/model ');
  await sees(/Which model/);
  // Newest first, which is why the last one added leads.
  assert.deepEqual(c.prompts[0]!.choices.map((x) => x.value), ['openrouter|https://openrouter.ai/api/v1|z-ai/glm', 'custom|http://127.0.0.1:9/v1|dolphin-8b']);
  c.prompts[0]!.done({ value: 'custom|http://127.0.0.1:9/v1|dolphin-8b' });
  await sees(/dolphin-8b/);
  assert.equal(new Settings(home).config()!.main.model, 'dolphin-8b');
  t.unmount();
});
test('/model says when nothing is remembered', async () => {
  const { sees, type, t, home, shell } = open(new DemoEngine());
  new Settings(home, {}).save({ mode: 'single', auth: 'api-key', main: { provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5' }, workers: [] });
  void shell.run();
  await sees(/What do you want/);
  await type('/model ');
  await sees(/Nothing is remembered yet/);
  t.unmount();
});
test('a pasted key is masked and never logged', async () => {
  const { c, t, sees } = open(new DemoEngine());
  const got = c.secret('Key', 'x'); await sees(/paste it here/);
  t.stdin.write('sk-ant-123'); await sees(/•{10}/); assert.doesNotMatch(t.lastFrame()!, /sk-ant/);
  t.stdin.write('\r'); assert.equal(await got, 'sk-ant-123');
  assert.ok(!c.lines.some((l) => /sk-ant/.test(l.text)) && c.history.length === 0); t.unmount();
});
test('Esc interrupts, and what is typed then goes to the retry', async () => {
  const demo = new DemoEngine(); const seen: string[] = [];
  const engine: Engine = { build: demo.build.bind(demo), structured: async (n, s, p, x) => {
    if (n === 'intent') return s.parse({ action: 'build', name: 'Z', idea: 'z', query: '', reply: '' });
    seen.push(p);
    if (seen.length === 1) await new Promise((_, no) => x.signal.addEventListener('abort', () => no(new Error('aborted'))));
    return demo.structured(n, s, p, x);
  } };
  const { shell, sees, type, t } = open(engine);
  void shell.run('z'); await sees(/Esc to interrupt/);
  await type('for kids'); t.stdin.write('\x1b'); await sees(/Interrupted/);
  await type('in French'); await sees(/Who will use it/);
  assert.match(seen[1]!, /for kids|in French/); assert.match(seen.join(), /in French/); t.unmount();
});
test('/update: at once when idle, otherwise after the step; a failed one carries on', async () => {
  const demo = new DemoEngine(); let release = () => {}; let held = false;
  const engine: Engine = { build: async (j, x) => { if (!held) { held = true; await new Promise<void>((r) => { release = r; }); } return demo.build(j, x); },
    structured: async (n, s, p, x) => (n === 'intent' ? s.parse({ action: 'build', name: 'Z', idea: 'z', query: '', reply: '' }) : demo.structured(n, s, p, x)) };
  const { shell, sees, type, t, app } = open(engine); const did: string[] = [];
  let u: object | null = null; (shell as any).o.findUpdate = async () => u;
  let quit = false; shell.onQuit = () => { quit = true; };
  void shell.run(); await sees(/What do you want/);
  await type('/update'); await sees(/have the latest/); assert.equal(shell.restart, null);
  u = { label: 'version 9.9.9', apply: async () => { did.push('failed'); throw new Error('no disk space'); } };
  await shell.lookForUpdate(); await sees(/newer Rogue is out: version 9\.9\.9/);
  await type('/update'); await sees(/no disk space/); assert.equal(quit, false); await sees(/What do you want to build/);
  await type('z'); await sees(/Who will use it/); await type('me'); await sees(/sold or used/); await type('2'); await sees(/right goal/); await type(''); await sees(/Which stack/); await type('1');
  for (let i = 0; i < 200 && !held; i++) await new Promise((r) => setTimeout(r, 20));
  await type('/update'); await sees(/as soon as this step is finished/); await new Promise((r) => setTimeout(r, 200)); assert.deepEqual(did, ['failed'], 'waits for the work');
  const state = () => new Store(app).load();
  release(); await sees(/no disk space[\s\S]*no disk space/); assert.equal(state().tasks[0]!.status, 'done'); assert.doesNotMatch(t.frames.join(""), /left half done/);
  await sees(/Short Links is ready/); assert.equal(quit, false, 'a failed update carries on by itself');
  u = { label: 'version 9.9.9', apply: async () => { did.push('ok'); } };
  await type('/update'); for (let i = 0; i < 150 && !quit; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(quit); assert.deepEqual(did, ['failed', 'failed', 'ok']); assert.deepEqual(shell.restart, ['resume', app]); t.unmount();
});

test('/update runs immediately when waiting at an in-project prompt and resumes the project', async () => {
  const demo = new DemoEngine();
  const engine: Engine = {
    build: (j, x) => demo.build(j, x),
    structured: async (n, s, p, x) => (n === 'intent' ? s.parse({ action: 'build', name: 'Z', idea: 'z', query: '', reply: '' }) : demo.structured(n, s, p, x)),
  };
  const { shell, sees, type, t, app } = open(engine);
  let applied = false;
  (shell as any).o.findUpdate = async () => ({ label: 'version 2.0.0', apply: async () => { applied = true; } });
  let quit = false; shell.onQuit = () => { quit = true; };
  void shell.run();
  await sees(/What do you want/);
  await type('z');
  await sees(/Who will use it/); // idle at an in-project question
  await type('/update');
  for (let i = 0; i < 150 && !quit; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(applied); assert.ok(quit);
  assert.deepEqual(shell.restart, ['resume', app]);
  t.unmount();
});

test('/cost, /skills, /skill, /memory, and /compact commands work from the shell', async () => {
  const seenPrompts: string[] = [];
  const engine: Engine = {
    structured: async (_n, s, prompt) => {
      seenPrompts.push(prompt);
      return s.parse({ action: 'reply', name: '', idea: '', query: '', reply: 'got it' });
    },
    build: async () => ({ session: 's', summary: 'ok' }),
    compact: async (focus) => `Compacted (${focus ?? 'default'})`,
  };
  const { shell, home, sees, type, t } = open(engine);
  mkdirSync(join(home, 'skills', 'greet'), { recursive: true });
  writeFileSync(join(home, 'skills', 'greet', 'SKILL.md'), '---\ndescription: Say hi\n---\nGreet $ARGUMENTS warmly.\n');

  void shell.run();
  await sees(/What do you want/);

  await type('/cost');
  await sees(/Session spend|No model calls/);

  await type('/skills');
  await sees(/\/greet.*Say hi/);

  await type('/memory add Always use strict types');
  await sees(/Saved memory/);
  await type('/memory');
  await sees(/Always use strict types/);
  await type('/memory forget strict');
  await sees(/Forgot:/);

  await type('/compact focus on tests');
  await sees(/Compacted \(focus on tests\)/);

  await type('/greet world');
  await sees(/got it/);
  assert.ok(seenPrompts.some((p) => p.includes('Greet world warmly.')));

  await shell.quit();
  t.unmount();
});
