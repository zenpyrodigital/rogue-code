import assert from 'node:assert/strict';
import { test } from 'node:test';
import { copyToClipboard, osc52 } from '../src/clipboard.js';

test('osc52 encodes text as base64 and wraps for tmux passthrough', () => {
  const b64 = Buffer.from('hello').toString('base64');
  assert.equal(osc52('hello', {}), `\x1b]52;c;${b64}\x07`);
  assert.equal(osc52('hello', { TMUX: '/tmp/tmux' }), `\x1bPtmux;\x1b\x1b]52;c;${b64}\x07\x1b\\`);
});

test('copyToClipboard prefers native pbcopy locally, tmux over SSH, and OSC 52 fallback', () => {
  const calls: string[] = [];
  const local = copyToClipboard('hi', {
    platform: 'darwin', env: {},
    exec: (cmd) => { calls.push(cmd); return cmd === 'pbcopy'; },
  });
  assert.deepEqual(local, { ok: true, via: 'native' });
  assert.deepEqual(calls, ['pbcopy']);

  const written: string[] = [];
  const ssh = copyToClipboard('remote', {
    platform: 'darwin', env: { SSH_CONNECTION: '1.2.3.4' }, isTTY: true,
    exec: () => false, write: (s) => written.push(s),
  });
  assert.deepEqual(ssh, { ok: true, via: 'osc52' });
  assert.equal(written.length, 1);
  assert.match(written[0]!, /\x1b\]52;c;/);
});
