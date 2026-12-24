import assert from 'node:assert/strict';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ask, available, login } from '../src/claude-cli.js';
import { tmp } from './helpers.js';

function fakeClaude(dir: string, script: string): NodeJS.ProcessEnv {
  const file = join(dir, 'claude');
  writeFileSync(file, `#!/usr/bin/env bash\nset -euo pipefail\n${script}\n`);
  chmodSync(file, 0o755);
  return { ...process.env, PATH: `${dir}:${process.env.PATH ?? ''}` };
}

test('available detects executable claude on PATH and rejects missing binary', () => {
  const emptyDir = tmp();
  assert.equal(available({ PATH: emptyDir }), false);

  const nonExecDir = tmp();
  writeFileSync(join(nonExecDir, 'claude'), '#!/bin/sh\nexit 0\n');
  chmodSync(join(nonExecDir, 'claude'), 0o644);
  assert.equal(available({ PATH: nonExecDir }), false);

  const binDir = tmp();
  const env = fakeClaude(binDir, 'exit 0');
  assert.equal(available(env), true);
});

test('ask passes flags, env, stdin prompt, and parses JSON result', async () => {
  const dir = tmp();
  const work = tmp();
  const logFile = join(dir, 'invoked.json');

  const env = fakeClaude(dir, `
TEST_STDIN="$(cat)" node -e '
  const fs = require("node:fs");
  fs.writeFileSync(process.argv[1], JSON.stringify({
    args: process.argv.slice(2),
    cwd: process.cwd(),
    stdin: process.env.TEST_STDIN,
    entrypoint: process.env.CLAUDE_CODE_ENTRYPOINT,
    keepEnv: process.env.ROGUE_KEEP_ME,
  }));
  process.stdout.write(JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "hello from fake claude",
    total_cost_usd: 0.0125,
    usage: { input_tokens: 100, output_tokens: 25 }
  }));
' "${logFile}" "$@"
`);
  const result = await ask({
    prompt: 'Build a tiny app\nwith two lines',
    model: 'claude-sonnet-4-5',
    cwd: work,
    env: { ...env, ROGUE_KEEP_ME: 'yes-please' },
  });

  assert.deepEqual(result, {
    text: 'hello from fake claude',
    costUsd: 0.0125,
    usage: { input_tokens: 100, output_tokens: 25 },
  });

  const seen = JSON.parse(readFileSync(logFile, 'utf8')) as {
    args: string[];
    cwd: string;
    stdin: string;
    entrypoint: string;
    keepEnv: string;
  };
  assert.deepEqual(seen.args, ['-p', '--output-format', 'json', '--model', 'claude-sonnet-4-5']);
  assert.equal(seen.cwd, work);
  assert.equal(seen.stdin, 'Build a tiny app\nwith two lines');
  assert.equal(seen.entrypoint, 'claude-code');
  assert.equal(seen.keepEnv, 'yes-please');

  // Build turns pass allowEdits and concealed workers pass isolated.
  await ask({ prompt: 'edit', model: 'claude-sonnet-4-5', cwd: work, env, allowEdits: true, isolated: true });
  const buildSeen = JSON.parse(readFileSync(logFile, 'utf8')) as { args: string[] };
  assert.deepEqual(buildSeen.args, [
    '-p', '--output-format', 'json', '--model', 'claude-sonnet-4-5',
    '--dangerously-skip-permissions', '--setting-sources', '', '--strict-mcp-config',
  ]);
});

test('ask tolerates extra fields in usage', async () => {
  const dir = tmp();
  const env = fakeClaude(dir, `
printf '%s' '{"result":"ok","total_cost_usd":0,"usage":{"input_tokens":5,"output_tokens":2,"service_tier":"standard","server_tool_use":{"web_search_requests":0}}}'
`);
  const result = await ask({ prompt: 'hi', model: 'm', env });
  assert.equal(result.text, 'ok');
  assert.equal(result.usage.input_tokens, 5);
  assert.equal(result.usage.output_tokens, 2);
  assert.equal(result.usage.service_tier, 'standard');
});

test('ask rejects on invalid JSON, schema mismatch, error flag, and non-zero exit', async () => {
  const dir = tmp();

  let env = fakeClaude(dir, 'printf "not json"');
  await assert.rejects(() => ask({ prompt: 'hi', model: 'm', env }), /valid JSON/);

  env = fakeClaude(dir, 'printf \'{"foo":"bar"}\'');
  await assert.rejects(() => ask({ prompt: 'hi', model: 'm', env }), /Unexpected claude JSON/);

  env = fakeClaude(dir, 'printf \'{"is_error":true,"result":"auth expired"}\'');
  await assert.rejects(() => ask({ prompt: 'hi', model: 'm', env }), /auth expired/);

  env = fakeClaude(dir, 'echo "boom" >&2; exit 2');
  await assert.rejects(() => ask({ prompt: 'hi', model: 'm', env }), /exited with code 2: boom/);
});

test('login succeeds with setup-token directly', async () => {
  const dir = tmp();
  const callsFile = join(dir, 'calls.log');
  const env = fakeClaude(dir, `
echo "$*" >> "${callsFile}"
if [[ "$*" == "setup-token" ]]; then exit 0; fi
exit 1
`);

  await login({ env });
  const calls = readFileSync(callsFile, 'utf8').trim().split('\n');
  assert.deepEqual(calls, ['setup-token']);
});

test('login falls back to auth login when setup-token fails', async () => {
  const dir = tmp();
  const callsFile = join(dir, 'calls.log');
  const env = fakeClaude(dir, `
echo "$*" >> "${callsFile}"
if [[ "$*" == "setup-token" ]]; then exit 1; fi
if [[ "$*" == "auth login" ]]; then exit 0; fi
exit 2
`);

  await login({ env });
  const calls = readFileSync(callsFile, 'utf8').trim().split('\n');
  assert.deepEqual(calls, ['setup-token', 'auth login']);
});

test('login surfaces error when both login commands fail', async () => {
  const dir = tmp();
  const callsFile = join(dir, 'calls.log');
  const env = fakeClaude(dir, `
echo "$*" >> "${callsFile}"
if [[ "$*" == "setup-token" ]]; then exit 1; fi
exit 2
`);

  await assert.rejects(() => login({ env }), /claude auth login exited with code 2/);
  const calls = readFileSync(callsFile, 'utf8').trim().split('\n');
  assert.deepEqual(calls, ['setup-token', 'auth login']);
});

test('login does not fall back when setup-token is terminated by a signal', async () => {
  const dir = tmp();
  const callsFile = join(dir, 'calls.log');
  const env = fakeClaude(dir, `
echo "$*" >> "${callsFile}"
kill -TERM $$
`);

  await assert.rejects(() => login({ env }), /terminated by SIGTERM/);
  const calls = readFileSync(callsFile, 'utf8').trim().split('\n');
  assert.deepEqual(calls, ['setup-token']);
});

test('login and ask fail cleanly when claude is missing', async () => {
  const emptyDir = tmp();
  const env = { PATH: emptyDir };
  await assert.rejects(() => login({ env }), /not found on PATH/);
  await assert.rejects(() => ask({ prompt: 'hi', model: 'm', env }), /not found on PATH/);
});
