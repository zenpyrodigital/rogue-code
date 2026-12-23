import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { findUpdate, newer } from '../src/update.js';
import { tmp } from './helpers.js';

const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const pkg = (build: string) => JSON.stringify({ name: 'x', version: '1.0.0', private: true, scripts: { build } });
const write = (n: string) => `node -e "require('fs').writeFileSync('built','${n}')"`;

test('a git copy updates, builds, and goes back when the new version is broken', async () => {
  const dev = tmp(); const mine = join(tmp(), 'copy');
  git(dev, 'init', '-b', 'main'); writeFileSync(join(dev, '.gitignore'), 'built\n'); writeFileSync(join(dev, 'package.json'), pkg(write('one'))); git(dev, 'add', '.'); git(dev, 'commit', '-m', '1');
  git(dev, 'clone', '--quiet', dev, mine); const built = () => readFileSync(join(mine, 'built'), 'utf8');
  const release = (b: string) => { writeFileSync(join(dev, 'package.json'), pkg(b)); git(dev, 'commit', '-am', 'next'); };
  assert.equal(await findUpdate(mine), null);
  release(write('two')); const u = await findUpdate(mine); assert.match(u!.label, /1 new change from origin\/main/);
  writeFileSync(join(mine, '.gitignore'), 'built\nmine\n'); await assert.rejects(u!.apply(() => {}), /not committed/); assert.match(readFileSync(join(mine, '.gitignore'), 'utf8'), /mine/);
  git(mine, 'checkout', '.gitignore'); await u!.apply(() => {}); assert.equal(built(), 'two'); assert.equal(await findUpdate(mine), null);
  const good = git(mine, 'rev-parse', 'HEAD'); writeFileSync(join(mine, 'built'), 'old');
  release('node -e "process.exit(1)"'); await assert.rejects((await findUpdate(mine))!.apply(() => {}), /went back/);
  assert.equal(git(mine, 'rev-parse', 'HEAD'), good); assert.equal(built(), 'two');
});
test('npm: nothing is installed by name until the package is published', async () => {
  let version = '1.0.1'; let asked = 0;
  const s = createServer((_q, r) => { asked++; r.end(JSON.stringify({ version })); }); await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${(s.address() as AddressInfo).port}`; const root = tmp();
  writeFileSync(join(root, 'package.json'), pkg('')); await assert.rejects(findUpdate(root, at), /not published yet/); assert.equal(asked, 0);
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0' }));
  const u = await findUpdate(root, at); assert.match(u!.label, /1\.0\.1/); await assert.rejects(u!.apply(() => {}), /not installed with npm install -g/);
  version = '1.0.0'; assert.equal(await findUpdate(root, at), null); version = '1.0.1 && rm'; await assert.rejects(findUpdate(root, at), /usable/);
  assert.ok(newer('1.10.0', '1.9.9') && !newer('0.9.9', '1.0.0')); s.close();
});
