import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { classifyLicense } from '../src/license.js';
import { goModules, packageLicenses, pythonLicense } from '../src/packages.js';
import { GPL, MIT, tmp } from './helpers.js';

const app = (files: Record<string, string>): string => {
  const root = tmp();
  for (const [p, c] of Object.entries(files)) { mkdirSync(dirname(join(root, p)), { recursive: true }); writeFileSync(join(root, p), c); }
  return root;
};
const pkg = (name: string, license?: string) => JSON.stringify({ name, version: '1.0.0', license });

test('npm: nested, scoped, pnpm and subfolder packages are all found', () => {
  const root = app({
    'node_modules/a/package.json': pkg('a', 'MIT'), 'node_modules/a/node_modules/b/package.json': pkg('b', 'GPL-3.0-only'),
    'node_modules/@s/c/package.json': pkg('@s/c'), 'node_modules/.pnpm/d@1/node_modules/d/package.json': pkg('d', 'AGPL-3.0'),
    'web/node_modules/e/package.json': pkg('e', 'BUSL-1.1'),
  });
  symlinkSync(join(root, 'node_modules/.pnpm/d@1/node_modules/d'), join(root, 'node_modules/d'));
  assert.deepEqual(packageLicenses(root), [{ ecosystem: 'npm', checked: 5, missing: [], flagged: ['@s/c@1.0.0: not stated', 'b@1.0.0: GPL-3.0-only', 'd@1.0.0: AGPL-3.0', 'e@1.0.0: BUSL-1.1'] }]);
});
test('python: every way of stating a license', () => {
  const py = (h: string, text: string | null = null) => pythonLicense(`Name: x\n${h}\n\nLicense: GPL (this is the description)`, text === null ? null : classifyLicense(text));
  assert.equal(py('License-Expression: MIT OR Apache-2.0'), null);
  assert.equal(py('License-Expression: LGPL-3.0-or-later'), 'LGPL-3.0-or-later');
  for (const c of ['MIT License', 'BSD License', 'Apache Software License', 'Python Software Foundation License', 'ISC License (ISCL)', 'The Unlicense (Unlicense)', 'Historical Permission Notice and Disclaimer (HPND)']) assert.equal(py(`Classifier: License :: OSI Approved :: ${c}`), null, c);
  for (const l of ['MIT', 'BSD', 'BSD-3-Clause', '3-Clause BSD License', 'Apache 2.0', 'Apache License, Version 2.0', 'Apache License 2.0', 'new BSD', 'PSF', 'BSD 3-Clause']) assert.equal(py(`License: ${l}`), null, l);
  assert.equal(py('Classifier: License :: OSI Approved :: Mozilla Public License 2.0 (MPL 2.0)'), 'Mozilla Public License 2.0 (MPL 2.0)');
  assert.equal(py('License: GPLv3'), 'GPLv3');
  assert.equal(py('License: Proprietary'), 'Proprietary');
  assert.equal(py('License: MIT for non-commercial use'), 'MIT for non-commercial use');
  assert.equal(py('License: MIT', GPL), 'GPL-3.0', 'the text outranks a friendlier label');
  assert.equal(py('', MIT), null);
  assert.equal(py(''), 'not stated');
  assert.equal(py('License: UNKNOWN'), 'not stated');
});
test('python: installed packages are found in a virtual environment', () => {
  const sp = '.venv/lib/python3.13/site-packages';
  const root = app({ 'requirements.txt': 'good\n', [`${sp}/good-1.dist-info/METADATA`]: 'Name: good\nVersion: 1\n', [`${sp}/good-1.dist-info/licenses/LICENSE`]: MIT, [`${sp}/bad-2.dist-info/METADATA`]: 'Name: bad\nVersion: 2\n', [`${sp}/bad-2.dist-info/COPYING`]: GPL });
  assert.deepEqual(packageLicenses(root), [{ ecosystem: 'Python', checked: 2, missing: [], flagged: ['bad@2: GPL-3.0'] }]);
});
test('go: go.mod is parsed, with replacements', () => {
  assert.deepEqual(goModules('module x\nrequire a.b/c v1.0.0 // indirect\nrequire (\n\t"d.e/f" v2.0.0\n\tg.h/i v0.1.0\n\tj.k/l v1.0.0\n)\nreplace d.e/f => m.n/o v3.0.0\nreplace (\n g.h/i => ./local\n j.k/l v9.0.0 => z/z v1.0.0\n)'), [
    { path: 'a.b/c', version: 'v1.0.0' }, { path: 'm.n/o', version: 'v3.0.0' }, { path: 'g.h/i', version: 'v0.1.0', local: './local' }, { path: 'j.k/l', version: 'v1.0.0' }]);
});
test('go: license texts come from the module cache or vendor folder', () => {
  const root = app({ 'go.mod': 'module x\nrequire (\n github.com/BurntSushi/toml v1.0.0\n a.b/gpl v1.0.0\n a.b/vend v1.0.0\n a.b/none v1.0.0\n a.b/gone v1.0.0\n a.b/../../../../.. v1\n)',
    '.cache/go-mod/github.com/!burnt!sushi/toml@v1.0.0/COPYING': MIT, '.cache/go-mod/a.b/gpl@v1.0.0/LICENSE': GPL, 'vendor/a.b/vend/LICENSE': MIT, '.cache/go-mod/a.b/none@v1.0.0/x.go': '' });
  assert.deepEqual(packageLicenses(root), [{ ecosystem: 'Go', checked: 4, missing: [], flagged: ['a.b/../../../../..@v1: not downloaded, so not checked', 'a.b/gone@v1.0.0: not downloaded, so not checked', 'a.b/gpl@v1.0.0: GPL-3.0', 'a.b/none@v1.0.0: no license file'] }]);
});
test('packages that are asked for but not installed are reported, not passed', () => {
  assert.deepEqual(packageLicenses(app({ 'api/requirements.txt': '# x\nflask\n', 'package.json': '{"dependencies":{"a":"1"}}' })).map((p) => [p.ecosystem, p.missing]).sort(), [['Python', ['api/requirements.txt']], ['npm', ['package.json']]]);
  assert.deepEqual(packageLicenses(app({ 'package.json': '{}', 'requirements.txt': '# none\n' })), []);
});
