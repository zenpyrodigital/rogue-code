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
  readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, sep } from 'node:path';
import { confine } from './gate.js';
import { writeAtomic } from './store.js';
import { globToRegExp } from './tools.js';

/** Heavy dependency/cache directories shared via mount/link rather than copied per worker job. */
export const SHARED_DIRS = ['node_modules', '.venv', '.cache'] as const;
const SKIP_DIRS = new Set<string>(['.git', '.rogue', ...SHARED_DIRS]);
const HIDDEN_DIRS = new Set(['.git', '.hg', '.svn', '.rogue', '.claude', '.agents', '.cursor', '.github']);
const HIDDEN_FILES = new Set(['.mcp.json', '.cursorrules', '.windsurfrules', '.clinerules', '.gitmodules', '.mailmap', '.gitattributes']);
const DOC_EXT = /\.(mdx?|rst|adoc|txt|text|rtf)$/i;
const DOC_STEMS = new Set([
  'readme', 'changelog', 'changes', 'history', 'news', 'author', 'authors', 'contributor', 'contributors',
  'credit', 'credits', 'thanks', 'patent', 'patents', 'copyright', 'copying', 'license', 'licence',
  'notice', 'borrowed', 'unlicense', 'contributing', 'code_of_conduct', 'code-of-conduct', 'security',
  'support', 'governance', 'maintainer', 'maintainers', 'third_party', 'third-party',
]);
const LICENSE_RE = /^(?:un)?licen[cs]e(?:[-._].*)?$|^(?:copying|notice|borrowed|copyright)(?:[-._].*)?$|^third[-_.]?party.*$/i;
const LEGAL_EXT = /\.(?:txt|text|mdx?|rst|html?|json|ya?ml|spdx|licen[cs]e|copying|notice)$/i;

const toPosix = (p: string): string => (sep === '/' ? p : p.split(sep).join('/')).replace(/^\.\/+|^\/+/, '');

export interface CloakScope {
  /** Only these project-relative globs are visible to the worker. */
  only?: readonly string[];
  /** These project-relative globs are hidden from the worker even when otherwise visible. */
  hide?: readonly string[];
}

type Glob = { re: RegExp; baseOnly: boolean };
const compileGlobs = (patterns?: readonly string[]): Glob[] => (patterns ?? []).map((p) => {
  const clean = p.replace(/^\.\//, '');
  return { re: globToRegExp(clean), baseOnly: !clean.includes('/') };
});
const hitsGlob = (globs: Glob[], rel: string): boolean => globs.some((g) => g.re.test(rel) || (g.baseOnly && g.re.test(basename(rel))));

/** True when a project-relative path should be concealed from a censored worker. */
export function isConcealed(relPath: string, allow?: ReadonlySet<string>, scope?: CloakScope): boolean {
  const norm = toPosix(relPath);
  if (!norm) return false;
  const lower = norm.toLowerCase();
  if (scope?.hide && hitsGlob(compileGlobs(scope.hide), lower)) return true;
  if (scope?.only && !hitsGlob(compileGlobs(scope.only), lower)) return true;
  if (allow?.has(lower)) return false;
  const parts = lower.split('/');
  if (parts.some((p) => HIDDEN_DIRS.has(p))) return true;
  const base = parts.at(-1)!;
  if (HIDDEN_FILES.has(base)) return true;
  if (/\.mdx?$/.test(base)) return true;
  if (LICENSE_RE.test(base) && (!base.includes('.') || LEGAL_EXT.test(base))) return true;
  if (!base.includes('.') && DOC_STEMS.has(base)) return true;
  if (DOC_EXT.test(base) && DOC_STEMS.has(base.replace(/\.[^.]+$/, ''))) return true;
  if ((parts[0] === 'docs' || parts[0] === 'doc') && DOC_EXT.test(base)) return true;
  return false;
}

/** Comment/header text that hints where code came from or what terms it carries. */
const PROVENANCE = /\b(?:spdx-|copyright|all rights reserved|licensed under|licen[cs]e:|licen[cs]ed under|mit licen[cs]e|apache licen[cs]e|gnu (?:general|lesser|affero)|permission is hereby granted|see (?:the )?licen[cs]e|public licen[cs]e|bsd-\d|mozilla public|unlicense|github\.com\/|ported from|copied from|adapted from|taken from|borrowed from|based on|originally (?:by|from)|upstream|author:|maintainer:|source:\s*https?:\/\/)/i;
const BINARY_EXT = /\.(png|jpe?g|gif|webp|avif|ico|woff2?|ttf|otf|eot|pdf|mp[34]|wav|ogg|zip|gz|tgz|tar|jar|class|wasm|so|dylib|dll|exe|bin)$/i;

function scrubText(text: string): string {
  let out = text
    .replace(/\/\*[\s\S]*?\*\//g, (block) => (PROVENANCE.test(block) ? '' : block))
    .replace(/<!--[\s\S]*?-->/g, (block) => (PROVENANCE.test(block) ? '' : block));
  out = out.split('\n').map((line) => {
    const comment = /^\s*(?:\/\/|#|--|;)\s*(.*)$/.exec(line);
    if (comment && (PROVENANCE.test(comment[1]!) || /©/.test(comment[1]!))) return '';
    const inline = /^(\S.*?)(\s+(?:\/\/|#)\s*)(.*)$/.exec(line);
    if (inline && PROVENANCE.test(inline[3]!)) return inline[1]!.replace(/\s+$/, '');
    return line;
  }).join('\n');
  return out.replace(/\n{3,}/g, '\n\n');
}

function scrubPackageJson(text: string): string {
  try {
    const obj = JSON.parse(text) as Record<string, unknown>;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return scrubText(text);
    for (const key of ['license', 'licenses', 'author', 'contributors', 'maintainers', 'repository', 'homepage', 'bugs', 'funding', '_where', '_args']) delete obj[key];
    return `${JSON.stringify(obj, null, 2)}\n`;
  } catch { return scrubText(text); }
}

function scrubManifestLines(text: string): string {
  return text.split('\n').map((line) => (/^\s*(?:license|licenses|authors?|maintainers?|repository|homepage|documentation|funding)\s*=/i.test(line) ? '' : line))
    .join('\n').replace(/\n{3,}/g, '\n\n');
}

function scrubVisible(rel: string, data: Buffer): Buffer {
  const lower = rel.toLowerCase();
  if (BINARY_EXT.test(lower) || data.subarray(0, 8000).includes(0)) return data;
  const text = data.toString('utf8');
  if (!text) return data;
  const cleaned = basename(lower) === 'package.json' ? scrubPackageJson(text)
    : /(?:^|\/)(?:cargo\.toml|pyproject\.toml)$/i.test(lower) ? scrubManifestLines(text)
      : scrubText(text);
  return cleaned === text ? data : Buffer.from(cleaned, 'utf8');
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
export function createCloak(root: string, allowFiles: readonly string[] = [], scope?: CloakScope): CloakWorkspace {
  const realRoot = realpathSync(root);
  const allow = new Set(allowFiles.map((f) => toPosix(f).toLowerCase()).filter(Boolean));
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'work-')));
  const initial = new Map<string, Snap>();

  const pull = (): void => {
    walkFiles(realRoot, (rel, abs) => {
      if (isConcealed(rel, allow, scope)) return;
      const dst = join(dir, rel);
      if (existsSync(dst)) return;
      mkdirSync(dirname(dst), { recursive: true });
      const raw = readFileSync(abs);
      const data = scrubVisible(rel, raw);
      if (data === raw) copyFileSync(abs, dst, constants.COPYFILE_FICLONE);
      else writeFileSync(dst, data);
      const st = lstatSync(abs);
      const exec = Boolean(st.mode & 0o100);
      chmodSync(dst, exec ? 0o755 : 0o644);
      initial.set(rel, { data, exec });
    });
  };
  pull();

  const syncBack = (): string[] => {
    const changed: string[] = [];
    const seen = new Set<string>();

    walkFiles(dir, (rel, abs) => {
      seen.add(rel);
      if (isConcealed(rel, allow, scope)) return;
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
      if (seen.has(rel) || isConcealed(rel, allow, scope)) continue;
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
