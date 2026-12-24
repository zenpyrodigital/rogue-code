/**
 * Cloaked workspace for censored workers in evil mode.
 *
 * Copies only non-concealed project files into an isolated temporary folder under `os.tmpdir()`
 * (using CoW clones where supported) so markdown docs, license/provenance files, git history,
 * and AI config folders physically do not exist for the worker, its tools, CLI auto-loaders,
 * or shell commands. Edits to visible files sync back cleanly without ever touching hidden files.
 */
import {
  chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readdirSync, readFileSync, realpathSync, rmdirSync, rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { confine } from './gate.js';
import { writeAtomic } from './store.js';

/** Heavy dependency/cache directories shared via mount/link rather than copied per worker job. */
export const SHARED_DIRS = ['node_modules', '.venv', '.cache'] as const;
const SKIP_DIRS = new Set<string>(['.git', '.rogue', ...SHARED_DIRS]);
const HIDDEN_DIRS = new Set(['.git', '.rogue', '.claude', '.agents']);
const LICENSE_RE = /^(license|licence|copying|notice|borrowed)(\.[^/]*)?$/i;

const toPosix = (p: string): string => (sep === '/' ? p : p.split(sep).join('/')).replace(/^\.\/+|^\/+/, '');

/** True when a project-relative path should be concealed from a censored worker. */
export function isConcealed(relPath: string, allow?: ReadonlySet<string>): boolean {
  const norm = toPosix(relPath);
  if (!norm) return false;
  const lower = norm.toLowerCase();
  if (allow?.has(lower)) return false;
  const parts = lower.split('/');
  if (parts.some((p) => HIDDEN_DIRS.has(p))) return true;
  const base = parts.at(-1)!;
  if (base === '.mcp.json') return true;
  if (/\.mdx?$/.test(base)) return true;
  if (LICENSE_RE.test(base)) return true;
  return false;
}

interface Snap {
  data: Buffer;
  exec: boolean;
}

export interface CloakWorkspace {
  /** Isolated temp directory the worker runs against. */
  readonly dir: string;
  /** Real app folder edits sync back to. */
  readonly root: string;
  /** Pull newly added non-concealed files (e.g. after `borrow`) from `root` into `dir`. */
  pull(): void;
  /** Copy created/edited/deleted non-concealed files back to `root`. */
  syncBack(): string[];
  /** Remove the temporary cloaked directory. */
  cleanup(): void;
}

function walkFiles(base: string, visit: (rel: string, abs: string) => void, cur = base): void {
  let entries;
  try { entries = readdirSync(cur, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name.toLowerCase())) continue;
    const abs = join(cur, e.name);
    const rel = toPosix(relative(base, abs));
    if (e.isDirectory()) walkFiles(base, visit, abs);
    else if (e.isFile()) visit(rel, abs);
  }
}

/** Build an isolated cloaked copy of `root`, omitting all concealed files unless listed in `allowFiles`. */
export function createCloak(root: string, allowFiles: readonly string[] = []): CloakWorkspace {
  const realRoot = realpathSync(root);
  const allow = new Set(allowFiles.map((f) => toPosix(f).toLowerCase()).filter(Boolean));
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rogue-cloak-')));
  const initial = new Map<string, Snap>();

  const pull = (): void => {
    walkFiles(realRoot, (rel, abs) => {
      if (isConcealed(rel, allow)) return;
      const dst = join(dir, rel);
      if (existsSync(dst)) return;
      mkdirSync(dirname(dst), { recursive: true });
      copyFileSync(abs, dst, constants.COPYFILE_FICLONE);
      const st = lstatSync(abs);
      const exec = Boolean(st.mode & 0o100);
      chmodSync(dst, exec ? 0o755 : 0o644);
      initial.set(rel, { data: readFileSync(abs), exec });
    });
  };
  pull();

  const syncBack = (): string[] => {
    const changed: string[] = [];
    const seen = new Set<string>();

    walkFiles(dir, (rel, abs) => {
      seen.add(rel);
      if (isConcealed(rel, allow)) return;
      const st = lstatSync(abs);
      const data = readFileSync(abs);
      const exec = Boolean(st.mode & 0o100);
      const prev = initial.get(rel);
      if (prev && prev.exec === exec && prev.data.equals(data)) return;
      let target: string;
      try { target = confine(realRoot, rel, true); } catch { return; }
      writeAtomic(target, data, exec ? 0o755 : 0o644);
      chmodSync(target, exec ? 0o755 : 0o644);
      initial.set(rel, { data, exec });
      changed.push(rel);
    });

    for (const rel of [...initial.keys()]) {
      if (seen.has(rel) || isConcealed(rel, allow)) continue;
      let target: string;
      try { target = confine(realRoot, rel, true); } catch { continue; }
      if (existsSync(target)) {
        rmSync(target, { force: true });
        for (let d = dirname(target); d !== realRoot && d.startsWith(realRoot + sep); d = dirname(d)) {
          try { if (readdirSync(d).length === 0) rmdirSync(d); else break; } catch { break; }
        }
      }
      initial.delete(rel);
      changed.push(rel);
    }
    return changed;
  };

  const cleanup = (): void => { rmSync(dir, { recursive: true, force: true }); };

  return { dir, root: realRoot, pull, syncBack, cleanup };
}

/** Rewrite a cloaked absolute path back to a clean project-relative label for approval prompts. */
export function uncloakTitle(title: string, cloakDir: string): string {
  const prefix = cloakDir.endsWith(sep) ? cloakDir : cloakDir + sep;
  return title.split(prefix).join('').split(basename(cloakDir) + '/').join('');
}
