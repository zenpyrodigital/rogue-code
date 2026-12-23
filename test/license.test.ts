import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyLicense, combine, headerLicense, nearestLicenses, spdxTier } from '../src/license.js';
import { GPL, MIT } from './helpers.js';

test('recognises licenses from their text', () => {
  assert.deepEqual(classifyLicense(MIT), { id: 'MIT', tier: 'permissive' });
  assert.equal(classifyLicense(GPL).id, 'GPL-3.0');
  assert.equal(classifyLicense(GPL).tier, 'copyleft');
  assert.equal(classifyLicense('GNU AFFERO GENERAL PUBLIC LICENSE Version 3').id, 'AGPL-3.0');
  assert.equal(classifyLicense('').tier, 'blocked');
  assert.equal(classifyLicense('All rights reserved.').tier, 'blocked');
});
test('extra terms on a permissive license are never waved through', () => {
  assert.equal(classifyLicense(`"Commons Clause" License Condition\n${MIT}`).tier, 'blocked');
  assert.equal(classifyLicense(`${MIT}\nFor non-commercial use only.`).tier, 'blocked');
  assert.equal(classifyLicense(MIT + 'You must show our logo. '.repeat(80)).tier, 'copyleft');
});
test('the closest license file wins', () => {
  const files = ['LICENSE', 'packages/ee/LICENSE', 'src/license.ts', 'LICENSE-APACHE'];
  assert.deepEqual(nearestLicenses(files, 'packages/ee/src/a.ts'), ['packages/ee/LICENSE']);
  assert.deepEqual(nearestLicenses(files, 'src/a.ts'), ['LICENSE', 'LICENSE-APACHE']);
  assert.deepEqual(nearestLicenses(['a/LICENSE'], 'b/x'), []);
});
test('strictest of several applies, and SPDX expressions parse', () => {
  assert.equal(combine([classifyLicense(MIT), classifyLicense(GPL)]).id, 'GPL-3.0');
  assert.equal(spdxTier('(MIT OR GPL-3.0-only)'), 'permissive');
  assert.equal(spdxTier('MIT AND GPL-3.0-only'), 'copyleft');
  assert.equal(spdxTier('SEE LICENSE IN x'), 'unknown');
  assert.equal(headerLicense('/* SPDX-License-Identifier: GPL-2.0-only */')?.tier, 'copyleft');
  assert.equal(headerLicense('const a = 1'), null);
});
