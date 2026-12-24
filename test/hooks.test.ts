import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { formatHooks, loadHooks, runHooks } from '../src/hooks.js';
import { tmp } from './helpers.js';

test('loadHooks merges project and user hooks.json files', () => {
  const proj = tmp();
  const home = tmp();
  mkdirSync(join(proj, '.rogue'), { recursive: true });
  writeFileSync(join(proj, '.rogue', 'hooks.json'), JSON.stringify({
    PreToolUse: [{ matcher: 'write_file', command: 'echo pre' }],
  }));
  writeFileSync(join(home, 'hooks.json'), JSON.stringify({
    PostToolUse: [{ command: 'echo post' }],
  }));

  const cfg = loadHooks(proj, home);
  assert.equal(cfg.PreToolUse.length, 1);
  assert.equal(cfg.PostToolUse.length, 1);
  assert.match(formatHooks(proj, home), /PreToolUse \(write_file\): echo pre/);
});

test('runHooks passes JSON payload on stdin, collects output, and blocks PreToolUse on exit 2', async () => {
  const proj = tmp();
  const home = tmp();
  mkdirSync(join(proj, '.rogue'), { recursive: true });
  writeFileSync(join(proj, '.rogue', 'hooks.json'), JSON.stringify({
    PreToolUse: [
      { matcher: '^write_file$', command: 'node -e "const d=JSON.parse(require(\'fs\').readFileSync(0,\'utf8\')); console.error(\'nope \' + d.tool); process.exit(2)"' },
      { matcher: '^read_file$', command: 'node -e "const d=JSON.parse(require(\'fs\').readFileSync(0,\'utf8\')); console.log(\'saw \' + d.event)"' },
    ],
  }));

  const blocked = await runHooks({ event: 'PreToolUse', tool: 'write_file', input: { path: 'a.ts' } }, { projectRoot: proj, home });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.reason, 'nope write_file');

  const ok = await runHooks({ event: 'PreToolUse', tool: 'read_file', input: { path: 'a.ts' } }, { projectRoot: proj, home });
  assert.equal(ok.blocked, false);
  assert.deepEqual(ok.notes, ['saw PreToolUse']);
});
