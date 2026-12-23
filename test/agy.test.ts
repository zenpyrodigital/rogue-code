import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ask, available } from '../src/agy.js';
import { tmp } from './helpers.js';

/** A fake `agy` that echoes what it was given, as their JSON envelope. */
function fakeAgy(dir: string, extra = ''): string {
  const file = join(dir, 'agy');
  writeFileSync(file, `#!/usr/bin/env bash\ncat > "${join(dir, 'seen.txt')}"\nprintf '${extra || '{"result":"built it","total_cost_usd":0.02}'}'\n`);
  chmodSync(file, 0o755);
  return file;
}

test('agy is run through a tmux session, not in our own process', async () => {
  const dir = tmp(); const out = tmp(); const home = join(dir, 'home');
  process.env.PATH = `${dir}:${process.env.PATH ?? ''}`;
  process.env.HOME = home;
  fakeAgy(dir);
  assert.equal(available(), true);
  let named = '';
  const r = await ask({ prompt: 'write the page', model: 'gemini-3-pro', cwd: out, effort: 'low', onSession: (s) => { named = s; } });
  assert.equal(r.text, 'built it');
  assert.match(named, /^rogue-agy-/);
  // The prompt arrived on stdin, and the session was named just as reported.
  assert.equal(readFileSync(join(dir, 'seen.txt'), 'utf8'), 'write the page');
  // Nothing is left running or behind.
  assert.throws(() => execFileSync('tmux', ['has-session', '-t', named], { stdio: 'pipe' }));
});

test('a failure from agy is reported with its last words', async () => {
  const dir = tmp(); const out = tmp();
  process.env.PATH = `${dir}:${process.env.PATH ?? ''}`;
  writeFileSync(join(dir, 'agy'), `#!/usr/bin/env bash\ncat > /dev/null\necho "quota is gone" >&2\nexit 3\n`);
  chmodSync(join(dir, 'agy'), 0o755);
  await assert.rejects(ask({ prompt: 'x', model: 'm', cwd: out }), /exited with code 3: quota is gone/);
});

test('interrupting kills the session', async () => {
  const dir = tmp(); const out = tmp();
  process.env.PATH = `${dir}:${process.env.PATH ?? ''}`;
  writeFileSync(join(dir, 'agy'), `#!/usr/bin/env bash\ncat > /dev/null\nsleep 30\nprintf '{"result":"late"}'\n`);
  chmodSync(join(dir, 'agy'), 0o755);
  const stop = new AbortController();
  const p = ask({ prompt: 'x', model: 'm', cwd: out, signal: stop.signal });
  await new Promise((r) => setTimeout(r, 700));
  stop.abort();
  await assert.rejects(p, /Stopped/);
});
