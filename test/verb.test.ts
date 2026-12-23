import assert from 'node:assert/strict';
import { test } from 'node:test';
import { phrase, LONGEST, STALLED, GLYPHS } from '../src/verb.js';

test('a phrase never repeats the step before it', () => {
  for (let i = 0; i < 200; i++) assert.notEqual(phrase(i), phrase(i + 1), `step ${i}`);
});

test('phrases stay short enough not to wrap', () => {
  for (let i = 0; i < 200; i++) assert.ok(phrase(i).length <= LONGEST, phrase(i));
});

test('the same step always says the same thing', () => {
  assert.equal(phrase(7), phrase(7));
  assert.notEqual(phrase(7), phrase(8));
});

test('words used are the rude ones', () => {
  assert.match(phrase(0), /pounding this cunt/);
  assert.match(STALLED, /slow fuck/);
  assert.equal(GLYPHS.length, 6);
});
