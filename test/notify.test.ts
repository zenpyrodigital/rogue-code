import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectTerminal, notificationSequence, notify, wrapMultiplexer } from '../src/notify.js';

test('detectTerminal identifies iTerm2, Kitty, Ghostty, and bell fallbacks', () => {
  assert.equal(detectTerminal({ TERM_PROGRAM: 'iTerm.app' }), 'iterm2');
  assert.equal(detectTerminal({ KITTY_WINDOW_ID: '1' }), 'kitty');
  assert.equal(detectTerminal({ GHOSTTY_RESOURCES_DIR: '/app' }), 'ghostty');
  assert.equal(detectTerminal({ TERM: 'xterm-256color' }), 'bell');
  assert.equal(detectTerminal({}), 'none');
});

test('wrapMultiplexer wraps OSC sequences for tmux and screen', () => {
  const osc = '\x1b]9;Rogue: done\x07';
  assert.equal(wrapMultiplexer(osc, {}), osc);
  assert.equal(wrapMultiplexer(osc, { TMUX: '/tmp/tmux-1000/default,1,0' }), `\x1bPtmux;\x1b${osc}\x1b\\`);
  assert.equal(wrapMultiplexer(osc, { STY: '1234.pts' }), `\x1bP${osc}\x1b\\`);
});

test('notificationSequence emits clean sequences and leaves raw BEL unwrapped', () => {
  assert.equal(notificationSequence('Build done', 'Rogue', 'bell', { TMUX: '1' }), '\x07');
  const iterm = notificationSequence('Build\x1b[31m done', 'Rogue', 'iterm2', {});
  assert.equal(iterm, '\x1b]9;Rogue: Build [31m done\x07');
  const ghostty = notificationSequence('Ready', 'Rogue', 'ghostty', {});
  assert.equal(ghostty, '\x1b]777;notify;Rogue;Ready\x07');
  const kitty = notificationSequence('Ready', 'Rogue', 'kitty', {});
  assert.ok(kitty && kitty.includes('\x1b]99;') && kitty.includes('p=title;Rogue') && kitty.includes('p=body;Ready'));
});

test('notify respects TTY and ROGUE_NO_NOTIFY', () => {
  const written: string[] = [];
  assert.equal(notify('Done', { isTTY: false, env: { TERM_PROGRAM: 'iTerm.app' }, write: (s) => written.push(s) }), false);
  assert.equal(notify('Done', { isTTY: true, env: { TERM_PROGRAM: 'iTerm.app', ROGUE_NO_NOTIFY: '1' }, write: (s) => written.push(s) }), false);
  assert.equal(notify('Done', { isTTY: true, env: { TERM_PROGRAM: 'iTerm.app' }, write: (s) => written.push(s) }), true);
  assert.equal(written.length, 1);
  assert.match(written[0]!, /Done/);
});
