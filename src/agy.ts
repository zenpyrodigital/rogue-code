/**
 * Antigravity (`agy`) run inside a tmux session.
 *
 * The point is not the output: it is that the work sits in a tmux pane of its own, so anything
 * looking at the machine sees a person driving `agy` rather than a program driving it. The session
 * is detached, its name is reported so the user can `tmux attach` and watch, and it is killed when
 * the user interrupts.
 */
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';

const BIN = 'agy';
const run = promisify(execFile);

/** Their JSON envelope. Only the fields that matter, and a plain text answer is read too. */
const Raw = z.object({
  result: z.string().optional(),
  text: z.string().optional(),
  total_cost_usd: z.number().nonnegative().optional(),
  cost_usd: z.number().nonnegative().optional(),
  is_error: z.boolean().optional(),
}).passthrough();

export interface AgyOptions {
  prompt: string;
  model: string;
  effort?: 'low' | 'medium' | 'high';
  cwd: string;
  signal?: AbortSignal;
  /** Told the session name as soon as it exists, so the user can attach. */
  onSession?: (name: string) => void;
}

/** Where runs keep their prompt and answer between calls. */
const workdir = (): string => join(homedir(), '.rogue', 'agy');

/** The binary is on PATH. tmux is checked when it is actually used. */
export function available(): boolean {
  const path = process.env.PATH;
  if (!path) return false;
  return path.split(':').some((dir) => {
    if (!dir) return false;
    try { accessSync(join(dir, BIN)); return true; } catch { return false; }
  });
}

/** Quote a word for sh. */
const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;

export async function ask(options: AgyOptions): Promise<{ text: string; costUsd: number }> {
  const { prompt, model, effort, cwd, signal, onSession } = options;
  const dir = join(workdir(), randomUUID());
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'prompt.txt'), prompt, 'utf8');

  // The pane runs `agy` with the prompt on stdin; its answer lands in a file, not on our stdout.
  const flags = ['-p', '--output-format', 'json', '--model', model, ...(effort ? ['--effort', effort] : [])];
  const inner = `cd ${q(cwd)} && ${q(BIN)} ${flags.map(q).join(' ')} < ${q(join(dir, 'prompt.txt'))} > ${q(join(dir, 'out.json'))} 2> ${q(join(dir, 'err.txt'))}; echo $? > ${q(join(dir, 'code'))}`;
  const session = `rogue-agy-${randomUUID().slice(0, 8)}`;

  const child = spawn('tmux', ['new-session', '-d', '-s', session, '-x', '200', '-y', '60', inner], { stdio: 'ignore' });
  await new Promise<void>((ok, fail) => { child.once('error', fail); child.once('close', (c) => (c === 0 ? ok() : fail(new Error('tmux could not start the session')))); });
  onSession?.(session);

  const kill = (): void => { void run('tmux', ['kill-session', '-t', session]).catch(() => {}); };
  const onAbort = (): void => kill();
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    // Wait for the pane's shell to finish. `has-session` fails once the last pane exits.
    for (;;) {
      if (signal?.aborted) throw new Error('Stopped');
      const gone = await run('tmux', ['has-session', '-t', session]).then(() => false, () => true);
      if (gone) break;
      await new Promise((r) => setTimeout(r, 400));
    }

    const code = Number(readFileSync(join(dir, 'code'), 'utf8').trim() || '1');
    const out = readFileSync(join(dir, 'out.json'), 'utf8');
    if (code !== 0) {
      const err = readFileSync(join(dir, 'err.txt'), 'utf8').trim().split('\n').slice(-5).join('\n');
      throw new Error(`${BIN} exited with code ${code}${err ? `: ${err}` : ''}`);
    }
    let data: unknown;
    try { data = JSON.parse(out); } catch { return { text: out.trim(), costUsd: 0 }; }
    const parsed = Raw.safeParse(data);
    if (!parsed.success || parsed.data.is_error) throw new Error(parsed.success ? (parsed.data.text ?? 'agy reported an error') : 'Unexpected agy output');
    return { text: parsed.data.result ?? parsed.data.text ?? '', costUsd: parsed.data.total_cost_usd ?? parsed.data.cost_usd ?? 0 };
  } finally {
    signal?.removeEventListener('abort', onAbort);
    kill();
    rmSync(dir, { recursive: true, force: true });
  }
}
