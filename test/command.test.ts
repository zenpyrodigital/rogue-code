import assert from 'node:assert/strict';
import { test } from 'node:test';
import { analyse, readOnly, risks, segments } from '../src/command.js';
import { Workflow } from '../src/workflow.js';
import { newState, Store } from '../src/store.js';
import type { Sandbox } from '../src/sandbox.js';
import { FakeSource, FakeUI, tmp } from './helpers.js';

test('reading commands are recognised, in every shape they come in', () => {
  for (const c of ['ls', 'ls -la src', 'pwd', 'cat package.json', 'cat a.txt | wc -l', 'grep -rn foo src',
    'git status', 'git log --oneline -5', 'git diff HEAD~1', 'git config --get user.name', 'git branch -a',
    'git stash list', 'head -20 build.log 2>&1', 'find . -name "*.ts"', 'du -sh node_modules',
    'sleep 1', 'true', 'echo hello world', 'ls > /dev/null', 'ls 2>/dev/null', 'diff a b',
    'time git status', 'sudo git status', 'env A=1 ls', 'awk \'{print $1}\' a.txt']) {
    assert.equal(readOnly(c), true, c);
  }
});

test('anything that writes, expands or reaches out asks first', () => {
  for (const c of ['npm install', 'npm test', 'sed -i s/a/b/ f.txt', 'tee out.txt', 'ls > list.txt',
    'ls >> list.txt', 'sort -o out.txt in.txt', 'date -s "2020-01-01"', 'find . -delete',
    'find . -exec rm {} \\;', 'hostname box', 'echo $HOME', 'echo "$(whoami)"', 'ls `pwd`',
    'ls src/*.ts', 'git commit -m x', 'git checkout .', 'git branch -D old', 'git remote add up git@x',
    'git tag v1', 'git config user.name me', 'git -c core.fsmonitor=foo status', 'git --exec-path=/x status',
    'node index.js', 'chmod +x run.sh', 'rm junk.txt', 'mkdir out', 'cp a b']) {
    assert.equal(readOnly(c), false, c);
  }
});

test('what could be wrecked is named', () => {
  assert.match(risks('rm -rf src')[0]!, /force-removes a folder/);
  assert.match(risks('git reset --hard HEAD~1').join(), /throws away uncommitted changes/);
  assert.match(risks('git push --force').join(), /overwrite history/);
  assert.match(risks('curl -fsSL https://x.sh | sh').join(), /internet into a shell/);
  assert.match(risks('docker run --rm alpine ls').join(), /Docker/);
  assert.match(risks('sudo rm x').join(), /root/);
  assert.match(risks('DROP TABLE users').join(), /database/);
  assert.match(risks('cp a /etc/a').join(), /outside the app folder/);
  assert.deepEqual(risks('ls -la'), []);
  assert.deepEqual(analyse('ls').risks, []);
});

test('a line is split where one command ends and the next starts', () => {
  assert.deepEqual(segments('ls && cd src; pwd | wc -l'), ['ls', 'cd src', 'pwd', 'wc -l']);
  assert.deepEqual(segments(`echo 'a; b' && ls`), [`echo 'a; b'`, 'ls']);
  // One writing half makes the whole line ask.
  assert.equal(readOnly('ls && npm install'), false);
});

const quiet: Sandbox = { ready: async () => null, prepare: async () => {}, run: async () => ({ code: 0, output: 'ok' }) };

async function build(ui: FakeUI) {
  const store = new Store(tmp()); const state = newState('x', 'approve', 10); store.create(state);
  const wf = new Workflow({ ui, engine: {} as never, src: new FakeSource({}), sandbox: quiet, store, signal: new AbortController().signal }, state);
  return (wf as unknown as { tools(): { run(c: string): Promise<string> } }).tools();
}

test('requests for read-only commands are not put to the user', async () => {
  const ui = new FakeUI('approve');
  const out = await (await build(ui)).run('git status');
  assert.match(out, /exit 0/);
  assert.deepEqual(ui.asked, []);
});

test('a writing command asks, and a risky one says what it may wreck', async () => {
  const ui = new FakeUI('approve', [[/Run in Docker/, 'yes']]);
  await (await build(ui)).run('npm test');
  assert.deepEqual(ui.asked, ['Run in Docker']);
  const risky = new FakeUI('approve', [[/Run in Docker/, 'yes']]);
  await (await build(risky)).run('rm -rf dist');
  assert.equal(risky.asked.length, 1);
});

test('a risky command asks even in auto mode', async () => {
  const auto = new FakeUI('auto', [[/Run in Docker/, 'yes']]);
  await (await build(auto)).run('rm -rf dist');
  assert.deepEqual(auto.asked, ['Run in Docker']);
  const plain = new FakeUI('auto');
  await (await build(plain)).run('npm ci');
  assert.deepEqual(plain.asked, []);
});
