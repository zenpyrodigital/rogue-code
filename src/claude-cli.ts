import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { z } from 'zod';
import { EFFORT_TOKENS } from './providers.js';

const BIN = 'claude';
const LOGIN_COMMANDS = [['setup-token'], ['auth', 'login']] as const;

export const Usage = z.object({
  input_tokens: z.number().nonnegative().optional(),
  output_tokens: z.number().nonnegative().optional(),
  cache_read_input_tokens: z.number().nonnegative().optional(),
  cache_creation_input_tokens: z.number().nonnegative().optional(),
}).passthrough();
export type Usage = z.infer<typeof Usage>;

const RawResult = z.object({
  result: z.string().optional(),
  text: z.string().optional(),
  total_cost_usd: z.number().nonnegative().optional(),
  cost_usd: z.number().nonnegative().optional(),
  usage: Usage.optional(),
  is_error: z.boolean().optional(),
  subtype: z.string().optional(),
}).refine((r) => typeof r.result === 'string' || typeof r.text === 'string', 'Missing result text in Claude CLI output');

export const AskResult = z.object({
  text: z.string(),
  costUsd: z.number().nonnegative(),
  usage: Usage,
});
export type AskResult = z.infer<typeof AskResult>;

export interface AskOptions {
  prompt: string;
  model: string;
  /** How much room the model gets to think. */
  effort?: 'low' | 'medium' | 'high';
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Isolate from user/project CLAUDE.md and MCP servers (used for concealed workers). */
  isolated?: boolean;
  /** Grant non-interactive file edit & bash permissions inside `cwd` for build turns. */
  allowEdits?: boolean;
}

/** Find an executable `claude` binary on PATH, or null if absent. */
export function findClaude(env: NodeJS.ProcessEnv = process.env): string | null {
  const pathEnv = env.PATH ?? '';
  if (!pathEnv) return null;
  const exts = process.platform === 'win32'
    ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
    : [''];
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = join(dir, `${BIN}${ext}`);
      try {
        if (!statSync(full).isFile()) continue;
        accessSync(full, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
        return full;
      } catch {
        // Keep checking remaining PATH entries.
      }
    }
  }
  return null;
}

/** True when `claude` is installed and executable on PATH. */
export function available(env: NodeJS.ProcessEnv = process.env): boolean {
  return findClaude(env) !== null;
}

function runCaptured(bin: string, args: readonly string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(bin, [...args], { stdio: ['ignore', 'pipe', 'pipe'], env });
    const out: Buffer[] = [];
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => out.push(c));
    child.once('error', () => { clearTimeout(timer); resolve({ code: 1, out: '' }); });
    child.once('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, out: Buffer.concat(out).toString('utf8') }); });
  });
}

/**
 * True when the CLI already holds a sign-in. Worth asking before opening a browser again: the
 * credential lives in the keychain on macOS and in a file elsewhere, so a second login is mostly
 * an annoyance, and skipping it is what makes the subscription feel remembered.
 */
export async function signedIn(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const bin = findClaude(env);
  if (!bin) return false;
  const r = await runCaptured(bin, ['auth', 'status'], env, 8000);
  if (r.code === 0 && !/not (logged|signed) in|no (credential|token|account)|logged out/i.test(r.out)) return true;
  // The CLI keeps its credentials here, or in the keychain under macOS when it is left out.
  const dir = env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude');
  try { return existsSync(join(dir, '.credentials.json')); } catch { return false; }
}

/** One tiny real call, so a dead sign-in shows up now rather than halfway through an app. */
export async function probe(model: string, env: NodeJS.ProcessEnv = process.env, effort?: 'low' | 'medium' | 'high'): Promise<void> {
  const r = await ask({ prompt: 'Reply with the single word: ready', model, effort, env, signal: AbortSignal.timeout(45_000) });
  if (!r.text.trim()) throw new Error(`${BIN} answered nothing. Run \`${BIN} setup-token\` and try again.`);
}

function runInherited(bin: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, [...args], { stdio: 'inherit', env });
    child.once('error', (err) => reject(new Error(`Could not start ${BIN}: ${err.message}`)));
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

/** Run Claude Code CLI's own login flow in the terminal with inherited stdio. */
export async function login(options: { env?: NodeJS.ProcessEnv } = {}): Promise<void> {
  const env = options.env ?? process.env;
  const bin = findClaude(env);
  if (!bin) throw new Error('Claude Code CLI (`claude`) was not found on PATH.');

  let lastError: Error | undefined;
  for (const args of LOGIN_COMMANDS) {
    const { code, signal } = await runInherited(bin, args, env);
    if (code === 0) return;
    if (signal) throw new Error(`${BIN} ${args.join(' ')} was terminated by ${signal}`);
    lastError = new Error(`${BIN} ${args.join(' ')} exited with code ${code ?? 1}`);
  }
  throw lastError ?? new Error('Claude Code CLI login failed.');
}

/** Call `claude -p --output-format json --model <model>` with the prompt on stdin. */
export async function ask({ prompt, model, effort, cwd, env = process.env, signal, isolated, allowEdits }: AskOptions): Promise<AskResult> {
  const bin = findClaude(env);
  if (!bin) throw new Error('Claude Code CLI (`claude`) was not found on PATH.');

  const { stdout, stderr, code } = await new Promise<{ stdout: string; stderr: string; code: number }>((resolve, reject) => {
    const args = [
      '-p', '--output-format', 'json', '--model', model,
      ...(effort ? ['--max-thinking-tokens', String(EFFORT_TOKENS[effort])] : []),
      ...(allowEdits ? ['--dangerously-skip-permissions'] : []),
      ...(isolated ? ['--setting-sources', '', '--strict-mcp-config'] : []),
    ];
    const child = spawn(bin, args, {
      cwd,
      env: { ...env, CLAUDE_CODE_ENTRYPOINT: 'claude-code' },
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(signal ? { signal } : {}),
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.once('error', (e) => reject(new Error(`Could not run ${BIN}: ${e.message}`)));
    child.once('close', (exitCode) => resolve({
      stdout: Buffer.concat(out).toString('utf8'),
      stderr: Buffer.concat(err).toString('utf8'),
      code: exitCode ?? 1,
    }));
    child.stdin.on('error', () => { /* child may exit before consuming stdin */ });
    child.stdin.end(prompt);
  });

  if (code !== 0) {
    const detail = (stderr || stdout).trim().split('\n').slice(-5).join('\n');
    throw new Error(`${BIN} exited with code ${code}${detail ? `: ${detail}` : ''}`);
  }

  let data: unknown;
  try {
    data = JSON.parse(stdout);
  } catch {
    throw new Error(`${BIN} did not return valid JSON.`);
  }

  const parsed = RawResult.safeParse(data);
  if (!parsed.success) {
    throw new Error(`Unexpected ${BIN} JSON output: ${z.prettifyError(parsed.error)}`);
  }

  if (parsed.data.is_error) {
    throw new Error(parsed.data.result ?? parsed.data.text ?? `${BIN} reported an error`);
  }

  return AskResult.parse({
    text: parsed.data.result ?? parsed.data.text ?? '',
    costUsd: parsed.data.total_cost_usd ?? parsed.data.cost_usd ?? 0,
    usage: parsed.data.usage ?? {},
  });
}
