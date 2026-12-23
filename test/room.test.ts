import assert from 'node:assert/strict';
import { test } from 'node:test';
import { estimate, fit, size, type Room } from '../src/room.js';

const big = (n = 4000): string => 'x'.repeat(n);
const talk = (): Room[] => [
  { role: 'system', content: 'rules' },
  { role: 'user', content: 'build a thing' },
  { role: 'assistant', content: null },
  { role: 'tool', content: big() },
  { role: 'assistant', content: null },
  { role: 'tool', content: big() },
  { role: 'assistant', content: 'done' },
  { role: 'user', content: 'now do more' },
  { role: 'assistant', content: 'ok' },
];

test('a conversation with room to spare is left alone', () => {
  const m = talk();
  fit(m, 100_000);
  assert.equal(m.length, 9);
  assert.equal(m[3]!.content!.length, 4000);
});

test('the biggest old tool output goes first, and the newest turn is kept', () => {
  const m = talk();
  const before = size(m);
  fit(m, Math.floor(before / 2));
  assert.match(m[3]!.content!, /call the tool again/);
  assert.equal(m[0]!.content, 'rules');
  assert.equal(m.at(-1)!.content, 'ok');
  assert.ok(size(m) < before);
});

test('whole turns are dropped only once nothing is left to clear', () => {
  const m = talk();
  fit(m, 5);
  assert.equal(m[0]!.content, 'rules');
  assert.equal(m.at(-1)!.content, 'ok');
  assert.ok(m.some((x) => x.content === 'now do more'), 'the newest user turn stays');
  assert.ok(!m.some((x) => x.role === 'assistant' && x.content === 'done'));
});

test('a small tool result is not worth clearing', () => {
  const m: Room[] = [{ role: 'system', content: 'r' }, { role: 'user', content: 'u' }, { role: 'tool', content: 'tiny' }, { role: 'assistant', content: 'a' }];
  fit(m, 1);
  assert.equal(m[2]!.content, 'tiny');
  assert.deepEqual(estimate('abcd'), 2);
});

test('clearing stops as soon as there is room again', () => {
  const m = talk();
  const limit = size(m) - estimate(big()) + 100;
  fit(m, limit);
  assert.match(m[3]!.content!, /call the tool again/);
  assert.equal(m[5]!.content!.length, 4000, 'the second one was not touched');
});
