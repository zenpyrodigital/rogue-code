import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { State } from './types.js';

/** Read a regular file; never follows a symlink, since containers can write to the app folder. */
export const readPlain = (p: string): Buffer | null => { try { return lstatSync(p).isFile() ? readFileSync(p) : null; } catch { return null; } };

/** Write to a new file, then rename. A symlink planted at `path` is replaced, never followed. */
export function writeAtomic(path: string, data: string | Buffer, mode = 0o666): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.rogue-${randomUUID()}.tmp`);
  writeFileSync(tmp, data, { flag: 'wx', mode });
  renameSync(tmp, path);
}

/** Nothing in it yet, apart from git that was just started. */
export function isEmpty(dir: string): boolean {
  if (!existsSync(dir)) return true;
  const git = join(dir, '.git');
  return readdirSync(dir).every((f) => f === '.DS_Store' || (f === '.git' && existsSync(join(git, 'refs', 'heads')) && readdirSync(join(git, 'refs', 'heads')).length === 0 && !existsSync(join(git, 'packed-refs'))));
}

export class Store {
  readonly dir: string;
  constructor(readonly root: string) { this.dir = join(root, '.rogue'); }

  get exists(): boolean { return existsSync(join(this.dir, 'state.json')); }

  create(state: State): void {
    if (!isEmpty(this.root)) {
      throw new Error(`${this.root} is not empty. Rogue only builds in a new or empty folder.`);
    }
    this.save(state);
  }

  load(): State {
    if (!this.exists) throw new Error(`No Rogue project in ${this.root}`);
    const s = JSON.parse(readFileSync(join(this.dir, 'state.json'), 'utf8')) as State;
    if (s.version !== 1) throw new Error(`Unsupported .rogue/state.json version ${String(s.version)}`);
    return s;
  }

  save(state: State): void {
    writeAtomic(join(this.dir, 'state.json'), JSON.stringify(state, null, 2) + '\n');
  }

  doc(name: string, markdown: string): void { writeAtomic(join(this.dir, name), markdown); }
}

export function newState(idea: string, mode: State['mode'], budgetUsd: number): State {
  return { version: 1, idea, step: 'goal', mode, budgetUsd, spentUsd: 0, tasks: [], borrowed: [] };
}

export function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'app';
}
