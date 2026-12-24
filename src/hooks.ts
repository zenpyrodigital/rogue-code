/**
 * User-configured lifecycle hooks from `.rogue/hooks.json` and `~/.rogue/hooks.json`.
 *
 * Supports `PreToolUse`, `PostToolUse`, `Notification`, and `AfterTask`.
 * Hook commands receive a JSON event payload on stdin. For `PreToolUse`, exit code 2
 * blocks the tool call and returns stderr/stdout as the reason.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

export const HOOK_EVENTS = ['PreToolUse', 'PostToolUse', 'Notification', 'AfterTask'] as const;
export type HookEvent = (typeof HOOK_EVENTS)[number];

const HookRule = z.object({
  matcher: z.string().optional(),
  command: z.string().min(1),
  timeoutMs: z.number().int().positive().max(120_000).optional(),
});
export type HookRule = z.infer<typeof HookRule>;

const HooksFile = z.object({
  PreToolUse: z.array(HookRule).optional(),
  PostToolUse: z.array(HookRule).optional(),
  Notification: z.array(HookRule).optional(),
  AfterTask: z.array(HookRule).optional(),
});
export type HooksConfig = Record<HookEvent, HookRule[]>;

export interface HookPayload {
  event: HookEvent;
  tool?: string;
  input?: unknown;
  output?: string;
  message?: string;
  root?: string;
}

export interface HookResult {
  blocked: boolean;
  reason?: string;
  notes: string[];
  warnings: string[];
}

const empty = (): HooksConfig => ({ PreToolUse: [], PostToolUse: [], Notification: [], AfterTask: [] });

function readFile(path: string): HooksConfig {
  if (!existsSync(path)) return empty();
  try {
    const parsed = HooksFile.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    if (!parsed.success) return empty();
    return {
      PreToolUse: parsed.data.PreToolUse ?? [],
      PostToolUse: parsed.data.PostToolUse ?? [],
      Notification: parsed.data.Notification ?? [],
      AfterTask: parsed.data.AfterTask ?? [],
    };
  } catch {
    return empty();
  }
}

/** Load merged hooks from `<project>/.rogue/hooks.json` and `~/.rogue/hooks.json`. */
export function loadHooks(projectRoot?: string, home = join(homedir(), '.rogue')): HooksConfig {
  const out = empty();
  const sources = [
    ...(projectRoot ? [join(projectRoot, '.rogue', 'hooks.json')] : []),
    join(home, 'hooks.json'),
  ];
  for (const file of sources) {
    const cfg = readFile(file);
    for (const ev of HOOK_EVENTS) out[ev].push(...cfg[ev]);
  }
  return out;
}

function matches(rule: HookRule, tool?: string): boolean {
  if (!rule.matcher || rule.matcher === '*') return true;
  if (!tool) return false;
  try { return new RegExp(rule.matcher).test(tool); } catch { return rule.matcher === tool; }
}

function runCommand(command: string, payload: HookPayload, cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    const child = spawn(isWin ? 'cmd' : 'sh', isWin ? ['/c', command] : ['-c', command], {
      cwd: existsSync(cwd) ? cwd : process.cwd(),
      env: { ...process.env, ROGUE_HOOK_EVENT: payload.event, ...(payload.tool ? { ROGUE_HOOK_TOOL: payload.tool } : {}) },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d: string) => { stdout = (stdout + d).slice(-16_000); });
    child.stderr.setEncoding('utf8').on('data', (d: string) => { stderr = (stderr + d).slice(-16_000); });
    const kill = (): void => { try { child.kill('SIGKILL'); } catch { /* gone */ } };
    const timer = setTimeout(kill, timeoutMs);
    const onAbort = (): void => kill();
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (e) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve({ code: 1, stdout, stderr: e.message }); });
    child.on('close', (code) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() }); });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(payload));
  });
}

/** Run every matching hook for `payload.event`. */
export async function runHooks(
  payload: HookPayload,
  options: { projectRoot?: string; home?: string; signal?: AbortSignal } = {},
): Promise<HookResult> {
  const cfg = loadHooks(options.projectRoot, options.home);
  const rules = cfg[payload.event].filter((r) => matches(r, payload.tool));
  const notes: string[] = [];
  const warnings: string[] = [];
  if (rules.length === 0) return { blocked: false, notes, warnings };

  const cwd = options.projectRoot ?? payload.root ?? process.cwd();
  for (const rule of rules) {
    if (options.signal?.aborted) break;
    const r = await runCommand(rule.command, payload, cwd, rule.timeoutMs ?? 15_000, options.signal);
    if (r.code === 0) {
      if (r.stdout) notes.push(r.stdout);
    } else if (r.code === 2 && payload.event === 'PreToolUse') {
      return { blocked: true, reason: r.stderr || r.stdout || `Blocked by PreToolUse hook: ${rule.command}`, notes, warnings };
    } else {
      warnings.push(`Hook "${rule.command}" exited ${r.code}${r.stderr ? `: ${r.stderr}` : ''}`);
    }
  }
  return { blocked: false, notes, warnings };
}

export function formatHooks(projectRoot?: string, home = join(homedir(), '.rogue')): string {
  const cfg = loadHooks(projectRoot, home);
  const rows: string[] = [];
  for (const ev of HOOK_EVENTS) {
    for (const r of cfg[ev]) rows.push(`- ${ev}${r.matcher ? ` (${r.matcher})` : ''}: ${r.command}`);
  }
  if (rows.length === 0) return 'No hooks configured. Add `.rogue/hooks.json` or `~/.rogue/hooks.json`.';
  return ['# Hooks', ...rows].join('\n');
}
