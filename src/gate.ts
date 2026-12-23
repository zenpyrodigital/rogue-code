import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { changes } from './editor.js';
import type { Mode, State } from './types.js';

/** Thrown when the user leaves a project: everything is saved, nothing went wrong. */
export class Stopped extends Error { constructor() { super('Stopped'); } }

export type LogKind = 'you' | 'step' | 'info' | 'agent' | 'tool' | 'ok' | 'warn' | 'error' | 'doc';
export interface Choice<T extends string = string> { value: T; label: string; hint?: string }

export type Pick<T extends string = string> = { value: T } | { text: string };

/** Everything the workflow needs from a front end. The terminal UI and the tests both implement it. */
export interface UI {
  log(kind: LogKind, text: string): void;
  update(state: State): void;
  busy(label: string | null): void;
  /** The user asked for less chatter. Notices that change no work stay out of the way. */
  quiet(): boolean;
  /** The user wants their own words passed to workers instead of the lead's version. */
  verbatim(): boolean;
  mode(): Mode;
  setMode(mode: Mode): void;
  /** Resolves at once unless plan mode is on, else when the user leaves it. */
  leftPlanMode(): Promise<void>;
  choose<T extends string>(title: string, choices: Choice<T>[], body?: string): Promise<T>;
  /** Like `choose`, but the user may type something instead. */
  pick<T extends string>(title: string, choices: Choice<T>[], hint: string, body?: string): Promise<Pick<T>>;
  ask(question: string, options?: string[], initial?: string): Promise<string>;
  /** The model wrote this many more tokens. */
  tokens?(n: number): void;
  /** Messages typed while Rogue was working. Each is handed out once. */
  notes(): string[];
  /** Open text in the user's editor. Null when nothing was changed or the editor failed. */
  edit(path: string, text: string): Promise<string | null>;
}

export interface Request {
  kind: 'edit' | 'command' | 'borrow';
  title: string;
  body: string;
  /** What "always allow" remembers. */
  key: string;
  /** Asked in every mode, and never remembered. */
  force?: boolean;
  /** For file changes: the file now and as proposed, so the user can edit the result. */
  file?: FileChange;
}
export interface FileChange { path: string; before: string; after: string }
export type Verdict = { ok: true; command?: string; text?: string } | { ok: false; message: string };

/** The part of the gate that a model's work goes through. */
export type Checker = { check(r: Request): Promise<Verdict> };

/** The one place where the three modes decide whether an action may run. */
export class Gate {
  private always = new Set<string>();
  constructor(private ui: UI) {}

  async check(r: Request): Promise<Verdict> {
    await this.ui.leftPlanMode();
    if (!r.force && (this.ui.mode() === 'auto' || this.always.has(r.key))) return { ok: true };
    const choices: Choice<'yes' | 'edit' | 'always' | 'no'>[] = [{ value: 'yes', label: 'Accept' }];
    if (r.file) choices.push({ value: 'edit', label: 'Edit the file', hint: 'opens your editor' });
    if (r.kind === 'command') choices.push({ value: 'edit', label: 'Edit the command' });
    if (!r.force) {
      choices.push({ value: 'always', label: { edit: 'Always allow file edits', command: 'Always allow this exact command', borrow: 'Always allow from this repo' }[r.kind] });
    }
    choices.push({ value: 'no', label: 'Reject' });
    let text: string | undefined;
    const hint = 'or type what to do instead';
    let picked = await this.ui.pick(r.title, choices, hint, r.body);
    // Saving in the editor is not approval: show the result and ask again.
    while ('value' in picked && picked.value === 'edit' && r.file) {
      text = await this.ui.edit(r.file.path, text ?? r.file.after) ?? text;
      picked = await this.ui.pick(text === undefined ? r.title : `${r.title} (with your edits)`, choices, hint, text === undefined ? r.body : changes(r.file.before, text));
    }
    if ('text' in picked) return { ok: false, message: `The user rejected this and said: ${picked.text}` };
    const pick = picked.value;
    const accepted: Verdict = text === undefined ? { ok: true } : { ok: true, text };
    if (pick === 'yes') return accepted;
    if (pick === 'always') { this.always.add(r.key); return accepted; }
    if (pick === 'edit') return { ok: true, command: await this.ui.ask('Command to run', undefined, r.body) };
    return { ok: false, message: 'The user rejected this. Try another way.' };
  }
}

/** The user's own notes. */
const RESERVED = new Set(['rogue.md']);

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
  if (write && parts.length === 1 && RESERVED.has(basename(rel).toLowerCase())) throw new Error('Only the user changes ROGUE.md');
  return real;
}
