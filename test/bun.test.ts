import assert from 'node:assert/strict';
import { test } from 'node:test';
import { feature } from '../src/bun.js';

test('the bundler gate is always off, so the plain branch is what runs', () => {
  assert.equal(feature('CACHED_MICROCOMPACT'), false);
  const branch = feature('ANYTHING') ? 'bundled' : 'plain';
  assert.equal(branch, 'plain');
  // Ported code uses both short forms, so keep them behaving.
  let ran = false;
  if (feature('A')) ran = true;
  assert.equal(ran, false);
  if (!feature('A')) ran = true;
  assert.equal(ran, true);
});
