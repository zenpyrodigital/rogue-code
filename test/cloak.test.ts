import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { createCloak, isConcealed } from '../src/cloak.js';
import { tmp } from './helpers.js';

test('isConcealed hides markdown, license, provenance, and AI/git config files unless allowed', () => {
  for (const p of [
    'ROGUE.md', 'CLAUDE.md', 'AGENTS.md', 'README.md', 'docs/spec.md', 'notes.mdx',
    'LICENSE', 'LICENSE.txt', 'NOTICE', 'BORROWED.md',
    '.git/config', '.rogue/state.json', '.claude/skills/x/SKILL.md', '.agents/rules.txt', '.mcp.json',
  ]) {
    assert.equal(isConcealed(p), true, `expected ${p} to be concealed`);
  }
  for (const p of ['src/app.ts', 'package.json', 'public/index.html', 'tests/unit.test.ts']) {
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
