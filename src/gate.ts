import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import type { Mode, State } from './types.js';

export type LogKind = 'step' | 'info' | 'agent' | 'tool' | 'ok' | 'warn' | 'error' | 'doc';
export interface Choice<T extends string = string> { value: T; label: string; hint?: string }

/** Everything the workflow needs from a front end. The terminal UI and the tests both implement it. */
export interface UI {
  log(kind: LogKind, text: string): void;
  update(state: State): void;
  busy(label: string | null): void;
  mode(): Mode;
  setMode(mode: Mode): void;
  /** Resolves at once unless plan mode is on, else when the user leaves it. */
  leftPlanMode(): Promise<void>;
  choose<T extends string>(title: string, choices: Choice<T>[], body?: string): Promise<T>;
  ask(question: string, options?: string[], initial?: string): Promise<string>;
}

export interface Request {
  kind: 'edit' | 'command' | 'borrow';
  title: string;
  body: string;
  /** What "always allow" remembers. */
  key: string;
  /** Asked in every mode, and never remembered. */
  force?: boolean;
}
export type Verdict = { ok: true; command?: string } | { ok: false; message: string };

/** The one place where the three modes decide whether an action may run. */
export class Gate {
  private always = new Set<string>();
  constructor(private ui: UI) {}

  async check(r: Request): Promise<Verdict> {
    await this.ui.leftPlanMode();
    if (!r.force && (this.ui.mode() === 'auto' || this.always.has(r.key))) return { ok: true };
    const choices: Choice<'yes' | 'edit' | 'always' | 'no'>[] = [{ value: 'yes', label: 'Accept' }];
    if (r.kind === 'command') choices.push({ value: 'edit', label: 'Edit the command' });
    if (!r.force) {
      choices.push({ value: 'always', label: { edit: 'Always allow file edits', command: 'Always allow this exact command', borrow: 'Always allow from this repo' }[r.kind] });
    }
    choices.push({ value: 'no', label: 'Reject, and say what to do instead' });
    const pick = await this.ui.choose(r.title, choices, r.body);
    if (pick === 'yes') return { ok: true };
    if (pick === 'always') { this.always.add(r.key); return { ok: true }; }
    if (pick === 'edit') return { ok: true, command: await this.ui.ask('Command to run', undefined, r.body) };
    const note = await this.ui.ask('What should it do instead?');
    return { ok: false, message: `The user rejected this${note ? ` and said: ${note}` : '. Try another way.'}` };
  }
}

/** Files that Rogue writes itself, from its own records. */
const RESERVED = new Set(['borrowed.md', 'notice']);

/**
 * Resolve a path the model gave and make sure it stays inside the app folder, symlinks included.
 * Compared in lower case because macOS treats `.GIT` and `.git` as the same folder.
 */
export function confine(root: string, path: string, write: boolean): string {
  const base = realpathSync(root);
  const abs = resolve(base, path);
  let there = abs;
  while (!existsSync(there) && dirname(there) !== there) there = dirname(there);
  const real = join(realpathSync(there), relative(there, abs));
  const rel = relative(base, real);
  if (rel === '..' || rel.startsWith('..' + sep) || resolve(base, rel) !== real) throw new Error(`${path} is outside the app folder`);
  const parts = rel.toLowerCase().split(sep);
  if (parts.includes('.git') || parts[0] === '.rogue') throw new Error(`${path} belongs to Rogue`);
  if (write && !rel) throw new Error('That is the app folder itself');
  if (write && parts.length === 1 && RESERVED.has(basename(rel).toLowerCase())) throw new Error(`Rogue writes ${rel} itself`);
  return real;
}
