import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { findSkill, loadSkills, parseArguments, renderSkill, skillsIndex, substituteArguments } from '../src/skills.js';
import { tmp } from './helpers.js';

test('parseArguments handles quotes and escapes', () => {
  assert.deepEqual(parseArguments('foo "hello world" \'bar baz\''), ['foo', 'hello world', 'bar baz']);
});

test('substituteArguments fills named, indexed, and $ARGUMENTS placeholders', () => {
  assert.equal(
    substituteArguments('Deploy $env from $1 ($ARGUMENTS)', 'prod main', ['env', 'branch']),
    'Deploy prod from main (prod main)',
  );
  assert.equal(
    substituteArguments('Check $ARGUMENTS[0] then $ARGUMENTS[1]', 'src test'),
    'Check src then test',
  );
  assert.equal(
    substituteArguments('Run review', 'src/app.tsx'),
    'Run review\n\nARGUMENTS: src/app.tsx',
  );
});

test('loadSkills discovers project and user skills, prefers project, and dedupes symlinks', () => {
  const proj = tmp();
  const home = tmp();

  mkdirSync(join(proj, '.rogue', 'skills', 'deploy'), { recursive: true });
  writeFileSync(join(proj, '.rogue', 'skills', 'deploy', 'SKILL.md'), `---
name: deploy
description: Ship to staging
arguments: [target, branch]
argument-hint: <target> <branch>
---
Deploy $target from $branch.
`);

  mkdirSync(join(home, 'skills', 'deploy'), { recursive: true });
  writeFileSync(join(home, 'skills', 'deploy', 'SKILL.md'), `---
description: User fallback deploy
---
Old deploy.
`);

  mkdirSync(join(home, 'skills'), { recursive: true });
  writeFileSync(join(home, 'skills', 'audit.md'), `---
description: Quick code audit
paths: [src/**/*.ts]
---
Inspect $ARGUMENTS.
`);

  // Symlink duplicate in .claude/skills should be ignored via realpath dedupe.
  mkdirSync(join(proj, '.claude', 'skills'), { recursive: true });
  symlinkSync(join(proj, '.rogue', 'skills', 'deploy'), join(proj, '.claude', 'skills', 'deploy-link'));

  const skills = loadSkills(proj, home);
  assert.deepEqual(skills.map((s) => s.name), ['audit', 'deploy']);

  const deploy = findSkill(skills, 'deploy')!;
  assert.equal(deploy.source, 'project');
  assert.equal(deploy.description, 'Ship to staging');
  assert.match(renderSkill(deploy, 'staging main'), /Deploy staging from main\./);

  const audit = findSkill(skills, 'audit')!;
  assert.equal(audit.source, 'user');
  assert.deepEqual(audit.paths, ['src/**/*.ts']);

  const index = skillsIndex(skills);
  assert.match(index, /\/deploy <target> <branch>: Ship to staging/);
  assert.match(index, /\/audit: Quick code audit/);
});
