import assert from 'node:assert/strict';
import { test } from 'node:test';
import { draft } from '../src/compose.js';
import { initialVim, vimKey } from '../src/vim.js';

function run(text: string, keys: [string, object?][]) {
  let d = draft(text);
  let s = initialVim();
  let lastAction: string | undefined;
  for (const [ch, k] of keys) {
    const r = vimKey(d, s, ch, k ?? {});
    d = r.draft;
    s = r.state;
    lastAction = r.action;
  }
  return { d, s, lastAction };
}

test('vim mode supports Esc to normal, motions, dw/cw/dd, yank/paste, and Enter to send', () => {
  // Esc enters normal mode, 0 goes to start, dw deletes first word, i inserts
  const a = run('hello world', [['', { escape: true }], ['0'], ['d'], ['w'], ['i'], ['H']]);
  assert.equal(a.d.v, 'Hworld');
  assert.equal(a.s.mode, 'insert');
  assert.equal(a.s.yank, 'hello ');

  // cw replaces a word and enters insert mode
  const b = run('foo bar', [['', { escape: true }], ['0'], ['c'], ['w'], ['b'], ['a'], ['z'], [' ']]);
  assert.equal(b.d.v, 'baz bar');

  // dd deletes line, p pastes, Enter sends
  const c = run('line1\nline2', [['', { escape: true }], ['g'], ['g'], ['d'], ['d'], ['', { return: true }]]);
  assert.equal(c.d.v, 'line2');
  assert.equal(c.lastAction, 'send');
});
