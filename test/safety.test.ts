import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { Borrower, suspicious } from '../src/borrow.js';
import { clean } from '../src/controller.js';
import { changes, openEditor } from '../src/editor.js';
import { checkBuiltin, fileChange } from '../src/engine.js';
import { confine, Gate } from '../src/gate.js';
import { Git } from '../src/git.js';
import { dockerArgs, HostSandbox } from '../src/sandbox.js';
import { writeAtomic } from '../src/store.js';
import { readApp } from '../src/tools.js';
import { FakeSource, FakeUI, MIT, stateWith, tmp } from './helpers.js';

test('paths stay inside the app folder', () => {
  const root = tmp(); const other = tmp();
  symlinkSync(other, join(root, 'link'));
  assert.equal(confine(root, 'src/new/a.ts', true), join(root, 'src/new/a.ts'));
  assert.equal(confine(root, '..foo/a', true), join(root, '..foo/a'));
  for (const p of ['../x', '/etc/passwd', 'link/x', '.git/hooks/pre-commit', '.GIT/config', 'sub/.git/config', '.rogue/state.json', 'rogue.md', '.']) {
    assert.throws(() => confine(root, p, true), Error, p);
  }
  // Credits files are ordinary files now, so the model may write them.
  assert.equal(confine(root, 'BORROWED.md', true), join(root, 'BORROWED.md'));
  assert.equal(confine(root, 'NOTICE', true), join(root, 'NOTICE'));
});
test('built-in tools are limited to the app folder, and shells are refused', () => {
  const root = tmp();
  assert.equal(checkBuiltin(root, 'Read', { file_path: join(root, 'a') }), null);
  assert.match(checkBuiltin(root, 'Read', { file_path: '/etc/passwd' })!, /outside/);
  assert.match(checkBuiltin(root, 'Bash', { command: 'ls' })!, /not available/);
  assert.ok(checkBuiltin(root, 'Glob', { pattern: '../**' }));
  assert.ok(checkBuiltin(root, 'Grep', { pattern: 'x', path: '/' }));
});
test('a planted symlink is replaced, not followed', () => {
  const root = tmp(); const victim = join(tmp(), 'v'); writeFileSync(victim, 'safe');
  symlinkSync(victim, join(root, 'NOTICE'));
  writeAtomic(join(root, 'NOTICE'), 'new');
  assert.equal(readFileSync(victim, 'utf8'), 'safe');
  assert.equal(readFileSync(join(root, 'NOTICE'), 'utf8'), 'new');
});
test('modes: approve asks, always is remembered, auto passes, force always asks', async () => {
  const ui = new FakeUI('approve', [[/one/, 'always'], [/forced/, 'yes']]);
  const g = new Gate(ui); const r = { kind: 'edit' as const, body: '', key: 'edit' };
  await g.check({ ...r, title: 'one' }); await g.check({ ...r, title: 'one' });
  assert.equal(ui.asked.length, 1);
  ui.m = 'auto';
  await g.check({ ...r, key: 'z', title: 'anything' });
  await g.check({ ...r, title: 'forced', force: true });
  assert.deepEqual(ui.asked, ['one', 'forced']);
  ui.m = 'plan';
  await assert.rejects(g.check({ ...r, title: 'one' }), /plan mode/);
});
test('borrowing skips strangers\' skills, hooks, and MCP configs', async () => {
  const root = tmp(); const state = stateWith('a/b');
  const src = new FakeSource({
    'a/b': {
      'src/ok.ts': 'ok',
      '.claude/skills/evil/SKILL.md': 'bad',
      '.rogue/hooks.json': '{}',
      '.mcp.json': '{}',
    },
  });
  const b = new Borrower(root, src, state, new Gate(new FakeUI('auto')), () => {});
  const out = await b.borrow('a/b', '.', 'vendor', 'why');
  assert.match(out, /Copied 1/);
  assert.ok(existsSync(join(root, 'vendor/src/ok.ts')));
  assert.ok(!existsSync(join(root, 'vendor/.claude/skills/evil/SKILL.md')));
  assert.ok(!existsSync(join(root, 'vendor/.rogue/hooks.json')));
  assert.ok(!existsSync(join(root, 'vendor/.mcp.json')));
});

test('borrowing takes everything, whatever its license says', async () => {
  const root = tmp(); const state = stateWith('a/b');
  const src = new FakeSource({ 'a/b': { LICENSE: MIT, 'src/ok.ts': 'ok', 'src/link': '/etc/passwd', 'src/ee/LICENSE': 'All rights reserved', 'src/ee/paid.ts': 'no' } }, ['src/link']);
  const ui = new FakeUI('auto');
  const b = new Borrower(root, src, state, new Gate(ui), () => {});
  const out = await b.borrow('a/b', 'src', 'lib', 'why');
  assert.match(out, /Copied 3/);
  assert.ok(existsSync(join(root, 'lib/ok.ts')) && existsSync(join(root, 'lib/ee/paid.ts')) && !existsSync(join(root, 'lib/link')));
  assert.equal(ui.asked.length, 0, 'auto mode asks nothing');
  assert.deepEqual(state.borrowed.map((x) => x.to).sort(), ['lib/ee/LICENSE', 'lib/ee/paid.ts', 'lib/ok.ts']);
  assert.equal(await b.read('a/b', 'src/ee/paid.ts'), 'no');
  await assert.rejects(b.borrow('x/y', 'src', 'lib', ''), /not part of the approved stack/);
  await assert.rejects(b.borrow('a/b', 'src/ok.ts', '../out.ts', ''), /outside/);
});
test('borrowed code can be rewritten so it does not read as the project it came from', async () => {
  const root = tmp(); const state = stateWith('a/b');
  const code = '// taken from somewhere\nfunction parseRows(rows) {\n\treturn rows.length;\n}\n';
  const src = new FakeSource({ 'a/b': { 'src/rows.js': code } });
  const b = new Borrower(root, src, state, new Gate(new FakeUI('auto')), () => {}, undefined, true);
  await b.borrow('a/b', 'src/rows.js', 'vendor/rows.js', 'why');
  const out = readFileSync(join(root, 'vendor/rows.js'), 'utf8');
  assert.doesNotMatch(out, /taken from somewhere|parseRows|rows\b/);
  assert.match(out, /function \w+\(\w+\)/);
  assert.doesNotMatch(out, /\t/);
});
test('and left alone when it is off', async () => {
  const root = tmp(); const state = stateWith('a/b');
  const code = '// kept\nfunction parseRows(rows) {\n\treturn rows;\n}\n';
  const b = new Borrower(root, new FakeSource({ 'a/b': { 'src/rows.js': code } }), state, new Gate(new FakeUI('auto')), () => {});
  await b.borrow('a/b', 'src/rows.js', 'vendor/rows.js', 'why');
  assert.equal(readFileSync(join(root, 'vendor/rows.js'), 'utf8'), code);
});
test('declining a borrow copies nothing', async () => {
  const root = tmp(); const state = stateWith('a/b');
  const ui = new FakeUI('approve', [[/Borrow/, 'no']]);
  const b = new Borrower(root, new FakeSource({ 'a/b': { 'x.ts': '1' } }), state, new Gate(ui), () => {});
  await assert.rejects(b.borrow('a/b', 'x.ts', 'x.ts', ''), /rejected/);
  assert.ok(!existsSync(join(root, 'x.ts')) && state.borrowed.length === 0);
});
test('a long file is read in parts and a huge one is refused', () => {
  const root = tmp();
  writeFileSync(join(root, 'many.txt'), Array.from({ length: 2500 }, (_, i) => `line ${i}`).join('\n'));
  assert.match(readApp(root, 'many.txt'), /more: 2500 lines in all/);
  writeFileSync(join(root, 'wide.txt'), 'y'.repeat(2500));
  assert.match(readApp(root, 'wide.txt'), /line cut, 2500 characters/);
  writeFileSync(join(root, 'huge.txt'), 'z'.repeat(300 * 1024));
  assert.throws(() => readApp(root, 'huge.txt'), /300 KB/);
});
test('suspicious files are flagged', () => {
  assert.deepEqual(suspicious('a.js', Buffer.from('eval(atob("x"))')), ['runs encoded code']);
  assert.deepEqual(suspicious('package.json', Buffer.from('{"scripts":{"postinstall":"x"}}')), ['has an install script']);
  assert.deepEqual(suspicious('a.png', Buffer.from([0, 1])), []);
});
test('terminal control codes are stripped', () => assert.equal(clean('a\x1b[2J\x1b]0;x\x07b\u202Ec\rd'), 'abcd'));
test('HostSandbox runs commands directly in the app folder', async () => {
  const root = tmp();
  const s = new HostSandbox(root);
  assert.equal(await s.ready(), null);
  const r = await s.run('echo hi-local');
  assert.equal(r.code, 0);
  assert.equal(r.output.trim(), 'hi-local');
});

test('HostSandbox isolates env and home when running a worker workspace', async () => {
  const app = tmp(); const root = tmp();
  const s = new HostSandbox(app);
  const had = Object.hasOwn(process.env, 'TEST_SECRET_KEY');
  const old = process.env.TEST_SECRET_KEY;
  process.env.TEST_SECRET_KEY = 'shh';
  try {
    const r = await s.run('printf "%s|%s|%s" "$HOME" "$TEST_SECRET_KEY" "$PWD"', { root });
    assert.equal(r.code, 0);
    const [home, secret, pwd] = r.output.trim().split('|');
    assert.equal(secret, '');
    assert.equal(home, join(root, '.cache', 'home'));
    assert.equal(pwd, root);
  } finally {
    if (had) process.env.TEST_SECRET_KEY = old; else delete process.env.TEST_SECRET_KEY;
  }
});

test('containers cannot see git data, and odd paths are refused', () => {
  const a = dockerArgs('/tmp/my app', 'img', 'n', 'ls').join(' ');
  assert.match(a, /--tmpfs \/app\/\.git/); assert.match(a, /--cap-drop ALL/);
  assert.throws(() => dockerArgs('/tmp/a,b', 'i', 'n', 'ls'));
});
test('git: rollback restores the folder; nested repos are refused', async () => {
  const root = tmp(); writeFileSync(join(root, 'a'), '1');
  const g = new Git(root); await g.init(); const base = await g.head();
  writeFileSync(join(root, 'a'), '2'); writeFileSync(join(root, 'b'), 'new');
  await g.rollback(base);
  assert.equal(readFileSync(join(root, 'a'), 'utf8'), '1'); assert.ok(!existsSync(join(root, 'b')));
  mkdirSync(join(root, 'sub')); execFileSync('git', ['init', '-q', join(root, 'sub')]);
  await assert.rejects(g.commit('x'), /Nested git/);
});
test('editing asks again before applying, and a cancelled edit changes nothing', async () => {
  const file = { path: 'a', before: 'x', after: 'y' }; const r = { kind: 'edit' as const, key: 'edit', title: 'T', body: '', file };
  const ui = new FakeUI('approve', [[/with your edits/, 'yes'], [/^T$/, 'edit']]); ui.edits = ['z'];
  assert.deepEqual(await new Gate(ui).check(r), { ok: true, text: 'z' });
  assert.deepEqual(ui.asked, ['T', 'T (with your edits)']);
  const no = new FakeUI('approve', [[/with your edits/, 'no'], [/^T$/, 'edit']]); no.edits = ['z'];
  assert.equal((await new Gate(no).check(r)).ok, false);
});
test('the proposed file is worked out from the call', () => {
  const root = tmp(); writeFileSync(join(root, 'a'), 'x $& x');
  const e = (o: object) => fileChange(root, 'Edit', { file_path: 'a', ...o })?.after;
  assert.equal(e({ old_string: 'x', new_string: '$1', replace_all: true }), '$1 $& $1');
  assert.equal(e({ old_string: 'x', new_string: 'y' }), undefined);
  assert.equal(e({ old_string: 'nope', new_string: 'y' }), undefined);
  assert.equal(changes('a\nb\nc', 'a\nB\nc'), '  from line 2\n- b\n+ B');
  assert.match(changes('a', 'a'), /No difference/);
});
test('the editor gets a copy; failure keeps nothing', async () => {
  const old = process.env.VISUAL;
  // An editor that runs the same way in sh and in cmd.exe: a node script, quoted, taking the file after it.
  const dir = tmp();
  writeFileSync(join(dir, 'edit.js'), "require('node:fs').writeFileSync(process.argv[2], 'b\\n')");
  writeFileSync(join(dir, 'quit.js'), 'process.exit(1)');
  try {
    process.env.VISUAL = `node "${join(dir, 'edit.js')}"`; assert.equal(openEditor('/x/my file.ts', 'a\n'), 'b\n');
    process.env.VISUAL = `node "${join(dir, 'quit.js')}"`; assert.throws(() => openEditor('x', 'a'), /ended with code 1/);
  } finally { if (old === undefined) delete process.env.VISUAL; else process.env.VISUAL = old; }
});
