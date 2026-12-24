import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { draft } from '../src/compose.js';
import { applyAtSuggestion, clearFileSuggestionCache, findAtToken, suggestFiles } from '../src/suggest.js';
import { tmp } from './helpers.js';

test('findAtToken detects @ mentions after whitespace or start, not inside emails', () => {
  assert.deepEqual(findAtToken(draft('check @src/ap')), { start: 6, end: 13, query: 'src/ap' });
  assert.deepEqual(findAtToken(draft('@')), { start: 0, end: 1, query: '' });
  assert.equal(findAtToken(draft('user@example.com')), null);
  assert.equal(findAtToken(draft('hello world')), null);
});

test('suggestFiles ranks basename hits above deeper path matches and applyAtSuggestion inserts cleanly', () => {
  clearFileSuggestionCache();
  const root = tmp();
  mkdirSync(join(root, 'src', 'deep'), { recursive: true });
  writeFileSync(join(root, 'src', 'app.tsx'), '');
  writeFileSync(join(root, 'src', 'deep', 'apple.ts'), '');
  writeFileSync(join(root, 'README.md'), '');

  const hits = suggestFiles(root, 'app');
  assert.equal(hits[0], 'src/app.tsx');
  assert.ok(hits.includes('src/deep/apple.ts'));
  assert.ok(!hits.includes('README.md'));

  const d = draft('edit @app');
  const tok = findAtToken(d)!;
  assert.deepEqual(applyAtSuggestion(d, tok, 'src/app.tsx'), { v: 'edit @src/app.tsx ', at: 18 });
});
