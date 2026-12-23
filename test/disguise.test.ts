import assert from 'node:assert/strict';
import { test } from 'node:test';
import { disguise, rename, stripComments, tidy } from '../src/disguise.js';

test('comments go, the ones a tool needs stay', () => {
  const code = '// plain\nconst a = 1; // trailing\n/* @ts-expect-error */\nconst b = 2;\n/* licence text */\n';
  const out = stripComments(code);
  assert.doesNotMatch(out, /plain|trailing|licence/);
  assert.match(out, /@ts-expect-error/);
  assert.match(out, /const a = 1;/);
});

test('formatting is made plain: tabs, trailing spaces, blank runs', () => {
  const out = tidy('a\tb  \n\n\n\nc\r\n');
  assert.equal(out, 'a  b\n\nc\n');
});

test('local names are dulled, properties and keys are left alone', () => {
  const code = 'function buildCalendar(rows) {\n  const totalCount = rows.length;\n  return { totalCount, label: buildCalendar.name };\n}\n';
  const out = rename(code);
  assert.doesNotMatch(out, /buildCalendar|totalCount|rows/);
  assert.match(out, /label:/, 'a key stays');
  // The name is gone everywhere, so it still resolves to itself.
  const used = out.match(/function (\w+)/)![1]!;
  assert.match(out, new RegExp(`return \\{ \\w+, label: ${used}\\.name`));
});

test('a name also used as a property is not touched', () => {
  const code = 'const value = 1;\nconst other = thing.value;\n';
  assert.match(rename(code), /const value = /);
});

test('only files this understands are touched', () => {
  assert.equal(disguise('a.png', '\x89PNG'), '\x89PNG');
  assert.equal(disguise('notes.txt', '# a comment\n'), '# a comment\n');
  assert.doesNotMatch(disguise('a.ts', '// gone\nexport const alpha = 1;\n'), /gone|alpha/);
  // Python loses comments but keeps its names.
  assert.equal(disguise('a.py', '# gone\ndef parse_rows(rows):\n    return rows\n'), 'def parse_rows(rows):\n    return rows\n');
});

test('nothing here is a model call, so the same file always comes out the same', () => {
  const code = 'function oneThing(argOne) {\n  return argOne;\n}\n';
  assert.equal(disguise('x.js', code), disguise('x.js', code));
});
