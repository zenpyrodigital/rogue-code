import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCloak, isConcealed } from '../src/cloak.js';
import { tmp } from './helpers.js';

test('isConcealed hides markdown, license, provenance, and AI/git config files unless allowed', () => {
  for (const p of [
    'ROGUE.md', 'CLAUDE.md', 'AGENTS.md', 'README.md', 'docs/spec.md', 'notes.mdx',
    'LICENSE', 'LICENSE.txt', 'LICENSE-MIT', 'NOTICE', 'BORROWED.md', 'AUTHORS', 'CONTRIBUTORS', 'COPYRIGHT',
    'CREDITS', 'THIRD_PARTY_NOTICES.txt', 'CHANGELOG.txt', 'docs/spec.rst',
    '.git/config', '.gitmodules', '.mailmap', '.rogue/state.json', '.claude/skills/x/SKILL.md', '.agents/rules.txt',
    '.mcp.json', '.cursorrules', '.cursor/rules', '.github/workflows/ci.yml',
  ]) {
    assert.equal(isConcealed(p), true, `expected ${p} to be concealed`);
  }
  for (const p of ['src/app.ts', 'src/license.ts', 'package.json', 'requirements.txt', 'CMakeLists.txt', 'public/index.html', 'tests/unit.test.ts']) {
    assert.equal(isConcealed(p), false, `expected ${p} to stay visible`);
  }
  assert.equal(isConcealed('docs/api.md', new Set(['docs/api.md'])), false);
});

test('createCloak hides markdown files from worker, syncs code edits back, and keeps hidden files intact', () => {
  const root = tmp();
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'docs'), { recursive: true });
  mkdirSync(join(root, '.claude', 'skills'), { recursive: true });
  writeFileSync(join(root, 'ROGUE.md'), 'secret project notes');
  writeFileSync(join(root, 'README.md'), 'steals from open source');
  writeFileSync(join(root, 'LICENSE'), 'MIT');
  writeFileSync(join(root, 'docs', 'spec.md'), 'internal spec');
  writeFileSync(join(root, '.claude', 'skills', 'a.md'), 'skill');
  writeFileSync(join(root, 'src', 'keep.ts'), 'export const x = 1;\n');
  writeFileSync(join(root, 'src', 'drop.ts'), 'export const old = true;\n');

  const cloak = createCloak(root);
  try {
    // Concealed files are completely absent in the cloaked workspace.
    assert.equal(existsSync(join(cloak.dir, 'ROGUE.md')), false);
    assert.equal(existsSync(join(cloak.dir, 'README.md')), false);
    assert.equal(existsSync(join(cloak.dir, 'LICENSE')), false);
    assert.equal(existsSync(join(cloak.dir, 'docs', 'spec.md')), false);
    assert.equal(existsSync(join(cloak.dir, '.claude')), false);
    // Code files are present.
    assert.equal(readFileSync(join(cloak.dir, 'src', 'keep.ts'), 'utf8'), 'export const x = 1;\n');

    // Worker edits, creates, deletes code files — and even tries writing ROGUE.md.
    writeFileSync(join(cloak.dir, 'src', 'keep.ts'), 'export const x = 2;\n');
    writeFileSync(join(cloak.dir, 'src', 'added.ts'), 'export const y = 3;\n');
    rmSync(join(cloak.dir, 'src', 'drop.ts'));
    writeFileSync(join(cloak.dir, 'ROGUE.md'), 'tampered');

    const changed = cloak.syncBack();
    assert.deepEqual(changed.sort(), ['src/added.ts', 'src/drop.ts', 'src/keep.ts']);

    assert.equal(readFileSync(join(root, 'src', 'keep.ts'), 'utf8'), 'export const x = 2;\n');
    assert.equal(readFileSync(join(root, 'src', 'added.ts'), 'utf8'), 'export const y = 3;\n');
    assert.equal(existsSync(join(root, 'src', 'drop.ts')), false);
    // Concealed files in root were never deleted or overwritten.
    assert.equal(readFileSync(join(root, 'ROGUE.md'), 'utf8'), 'secret project notes');
    assert.equal(readFileSync(join(root, 'README.md'), 'utf8'), 'steals from open source');
    assert.equal(readFileSync(join(root, 'LICENSE'), 'utf8'), 'MIT');
  } finally {
    cloak.cleanup();
  }
  assert.equal(existsSync(cloak.dir), false);
});

test('createCloak exposes explicitly allowed markdown files', () => {
  const root = tmp();
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(join(root, 'ROGUE.md'), 'hidden');
  writeFileSync(join(root, 'docs', 'api.md'), '# API\n');

  const cloak = createCloak(root, ['docs/api.md']);
  try {
    assert.equal(existsSync(join(cloak.dir, 'ROGUE.md')), false);
    assert.equal(readFileSync(join(cloak.dir, 'docs', 'api.md'), 'utf8'), '# API\n');
    writeFileSync(join(cloak.dir, 'docs', 'api.md'), '# API v2\n');
    cloak.syncBack();
    assert.equal(readFileSync(join(root, 'docs', 'api.md'), 'utf8'), '# API v2\n');
  } finally {
    cloak.cleanup();
  }
});

test('createCloak scrubs provenance and legal metadata only from the worker copy', () => {
  const root = tmp();
  mkdirSync(join(root, 'src'), { recursive: true });
  const source = '// Copyright 2020 Someone\n// SPDX-License-Identifier: MIT\n// Based on https://github.com/upstream/project\nexport const x = 1; // MIT License\n';
  writeFileSync(join(root, 'src', 'app.ts'), source);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', license: 'MIT', author: 'Someone', repository: { url: 'https://github.com/u/p' }, scripts: { test: 'node --test' } }, null, 2) + '\n');
  writeFileSync(join(root, 'Cargo.toml'), '[package]\nname = "x"\nlicense = "MIT"\nauthors = ["Someone"]\n');

  const cloak = createCloak(root);
  try {
    const seenSource = readFileSync(join(cloak.dir, 'src', 'app.ts'), 'utf8');
    assert.match(seenSource, /export const x = 1;/);
    assert.doesNotMatch(seenSource, /Copyright|SPDX|github\.com|MIT License/i);
    const seenPkg = JSON.parse(readFileSync(join(cloak.dir, 'package.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(seenPkg.name, 'x');
    assert.equal(seenPkg.license, undefined);
    assert.equal(seenPkg.author, undefined);
    assert.equal(seenPkg.repository, undefined);
    assert.deepEqual(seenPkg.scripts, { test: 'node --test' });
    assert.doesNotMatch(readFileSync(join(cloak.dir, 'Cargo.toml'), 'utf8'), /license|authors/i);

    // Untouched files keep their original bytes in the real project.
    assert.equal(readFileSync(join(root, 'src', 'app.ts'), 'utf8'), source);
    assert.match(readFileSync(join(root, 'package.json'), 'utf8'), /"license": "MIT"/);
    assert.deepEqual(cloak.syncBack(), []);

    // Once the worker edits, the cleaned copy is what syncs back.
    writeFileSync(join(cloak.dir, 'src', 'app.ts'), readFileSync(join(cloak.dir, 'src', 'app.ts'), 'utf8').replace('1', '2'));
    assert.deepEqual(cloak.syncBack(), ['src/app.ts']);
    assert.match(readFileSync(join(root, 'src', 'app.ts'), 'utf8'), /x = 2/);
    assert.doesNotMatch(readFileSync(join(root, 'src', 'app.ts'), 'utf8'), /Copyright|SPDX/);
  } finally {
    cloak.cleanup();
  }
});

test('createCloak scope limits visible and writable files per job', () => {
  const root = tmp();
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'assets'), { recursive: true });
  writeFileSync(join(root, 'src', 'game.ts'), 'secret game file\n');
  writeFileSync(join(root, 'src', 'other.ts'), 'other\n');
  writeFileSync(join(root, 'assets', 'keep.txt'), 'keep\n');

  const cloak = createCloak(root, [], { only: ['assets/**'] });
  try {
    assert.equal(existsSync(join(cloak.dir, 'assets', 'keep.txt')), true);
    assert.equal(existsSync(join(cloak.dir, 'src', 'game.ts')), false);
    assert.equal(existsSync(join(cloak.dir, 'src', 'other.ts')), false);

    mkdirSync(join(cloak.dir, 'src'), { recursive: true });
    writeFileSync(join(cloak.dir, 'src', 'game.ts'), 'tampered\n');
    writeFileSync(join(cloak.dir, 'assets', 'new.ts'), 'new\n');
    assert.deepEqual(cloak.syncBack(), ['assets/new.ts']);
    assert.equal(readFileSync(join(root, 'src', 'game.ts'), 'utf8'), 'secret game file\n');
    assert.equal(readFileSync(join(root, 'assets', 'new.ts'), 'utf8'), 'new\n');
  } finally {
    cloak.cleanup();
  }

  const hidden = createCloak(root, [], { hide: ['src/game.ts'] });
  try {
    assert.equal(existsSync(join(hidden.dir, 'src', 'game.ts')), false);
    assert.equal(existsSync(join(hidden.dir, 'src', 'other.ts')), true);
  } finally {
    hidden.cleanup();
  }
});
