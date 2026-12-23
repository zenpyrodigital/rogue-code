import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { confine } from './gate.js';
import { classifyLicense, combine, nearestLicenses, spdxTier } from './license.js';
import type { LicenseInfo } from './types.js';

export type Ecosystem = 'npm' | 'Python' | 'Go';
export interface PackageReport {
  ecosystem: Ecosystem;
  checked: number;
  /** Packages whose license is not plainly permissive, or could not be worked out. */
  flagged: string[];
  /** Files that ask for packages which were not found in the app folder. */
  missing: string[];
}

/** Read a regular file; never follows a symlink, since containers can write to the app folder. */
export const readPlain = (p: string): Buffer | null => { try { return lstatSync(p).isFile() ? readFileSync(p) : null; } catch { return null; } };
const isDir = (p: string): boolean => { try { return lstatSync(p).isDirectory(); } catch { return false; } };
const ls = (p: string): string[] => { try { return readdirSync(p); } catch { return []; } };

/** The license of a folder, from the text of the license files directly inside it. */
function fromFiles(dir: string, names = ls(dir)): LicenseInfo | null {
  const texts = nearestLicenses(names.filter((n) => !n.includes('/'))).map((n) => readPlain(join(dir, n))).filter((b) => b !== null);
  return texts.length ? combine(texts.map((b) => classifyLicense(b.toString('utf8')))) : null;
}

// ---- npm ----

function npm(nodeModules: string, add: (name: string, problem: string | null) => void): void {
  for (const name of ls(nodeModules)) {
    const dir = join(nodeModules, name);
    if (!isDir(dir)) continue;
    // pnpm keeps the real packages here and links to them.
    if (name === '.pnpm') { for (const p of ls(dir)) npm(join(dir, p, 'node_modules'), add); continue; }
    if (name.startsWith('.')) continue;
    if (name.startsWith('@')) { npm(dir, add); continue; }
    const raw = readPlain(join(dir, 'package.json'));
    if (raw) {
      try {
        const p = JSON.parse(raw.toString('utf8')) as { name?: string; version?: string; license?: string | { type?: string } };
        const id = typeof p.license === 'string' ? p.license : p.license?.type ?? 'not stated';
        add(`${p.name ?? name}@${p.version ?? '?'}`, spdxTier(id) === 'permissive' ? null : id);
      } catch { add(name, 'unreadable package.json'); }
    }
    npm(join(dir, 'node_modules'), add);
  }
}

// ---- Python ----

const PERMISSIVE_NAME = /^(the )?(mit|mit[- ]0|expat|isc|bsd|0bsd|(new|modified|simplified|revised|[23][- ]clause) bsd|bsd[- ][23][- ]clause|apache|apache[- ]2|apache software|psf|python software foundation|unlicense|the unlicense|public domain|zlib|zlib\/libpng|zope public|historical permission notice and disclaimer|cmu license)[\s,-]*(software )?(license)?,?\s*(version |v)?[\d.]*( ?\((mit|bsd|isc|hpnd|[^)]*unlicense[^)]*|[\w-]*)\))?$/i;
const COPYLEFT_NAME = /\b(a|l)?gpl|general public license|mozilla public|\bmpl\b|eclipse public|european union public/i;

const nameTier = (name: string): 'permissive' | 'copyleft' | 'unknown' =>
  COPYLEFT_NAME.test(name) ? 'copyleft' : PERMISSIVE_NAME.test(name.trim()) ? 'permissive' : spdxTier(name);

/** License problem of an installed Python package, or null when it is plainly permissive. */
export function pythonLicense(metadata: string, text: LicenseInfo | null): string | null {
  const head = metadata.split(/\r?\n\r?\n/, 1)[0]!.replace(/\r?\n[ \t]+/g, '\n ');
  const all = (key: string): string[] => [...head.matchAll(new RegExp(`^${key}: *(.*(?:\\n .*)*)`, 'gim'))].map((m) => m[1]!.trim()).filter((v) => v && !/^unknown$/i.test(v));

  const expression = all('License-Expression')[0];
  if (expression) return spdxTier(expression) === 'permissive' ? null : expression;

  const declared = all('Classifier').filter((c) => c.startsWith('License ::')).map((c) => c.split('::').at(-1)!.trim()).filter((c) => c !== 'OSI Approved');
  if (declared.length === 0) {
    const field = all('License')[0];
    // Some packages paste the whole license into this field.
    if (field?.includes('\n')) text ??= classifyLicense(field);
    else if (field) declared.push(field);
  }
  const tiers = declared.map(nameTier);
  if (tiers.includes('copyleft')) return declared.join(', ');
  // Text that names a known restriction outranks a friendly label. Text that is only unfamiliar does not.
  if (text && text.tier !== 'permissive' && text.id !== 'unrecognised') return text.id;
  if (tiers.length ? tiers.every((t) => t === 'permissive') : text?.tier === 'permissive') return null;
  if (text?.tier === 'permissive') return `${declared.join(', ')} (its license file reads as ${text.id})`;
  return declared.join(', ') || (text ? 'license text not recognised' : 'not stated');
}

function python(distInfo: string, add: (name: string, problem: string | null) => void): void {
  const raw = readPlain(join(distInfo, 'METADATA'));
  if (!raw) return;
  const meta = raw.toString('utf8');
  const get = (k: string): string => new RegExp(`^${k}: *(.+)$`, 'im').exec(meta)?.[1]?.trim() ?? '?';
  const texts = [fromFiles(distInfo), fromFiles(join(distInfo, 'licenses'))].filter((x) => x !== null);
  add(`${get('Name')}@${get('Version')}`, pythonLicense(meta, texts.length ? combine(texts) : null));
}

// ---- Go ----

/** Modules a go.mod needs, after its `replace` lines. `local` is a folder next to it. */
export function goModules(mod: string): { path: string; version: string; local?: string }[] {
  const need: [string, string][] = [];
  const replace: { from: string; at?: string; to: string; version?: string }[] = [];
  let block = '';
  for (const line of mod.split(/\r?\n/)) {
    const t = line.replace(/\/\/.*$/, '').trim();
    if (!t) continue;
    if (block && t === ')') { block = ''; continue; }
    const open = /^(\w+)\s*\($/.exec(t);
    if (open) { block = open[1]!; continue; }
    const words = t.split(/\s+/).map((w) => w.replace(/^["`]|["`]$/g, ''));
    const verb = block || words.shift()!;
    if (verb === 'require' && words.length >= 2) need.push([words[0]!, words[1]!]);
    const arrow = words.indexOf('=>');
    if (verb === 'replace' && arrow > 0) replace.push({ from: words[0]!, at: arrow > 1 ? words[1] : undefined, to: words[arrow + 1] ?? '', version: words[arrow + 2] });
  }
  return need.map(([path, version]) => {
    const r = replace.find((x) => x.from === path && x.at === version) ?? replace.find((x) => x.from === path && !x.at);
    if (!r) return { path, version };
    return r.version ? { path: r.to, version: r.version } : { path, version, local: r.to };
  });
}

/** Go stores capital letters as `!` plus the small letter, for file systems that ignore case. */
const goEscape = (s: string): string => s.replace(/[A-Z]/g, (c) => `!${c.toLowerCase()}`);
const NOT_THERE = 'not downloaded, so not checked';
export const GO_CACHE = '.cache/go-mod';

function go(root: string, dir: string, mod: string, add: (name: string, problem: string | null) => void): void {
  for (const m of goModules(mod)) {
    // A local replacement is the app's own code, or borrowed code that already has its credit.
    if (m.local) continue;
    const name = `${m.path}@${m.version}`;
    const found = [join(root, GO_CACHE, `${goEscape(m.path)}@${goEscape(m.version)}`), join(dir, 'vendor', m.path)].find((p) => {
      try { return isDir(confine(root, p, false)); } catch { return false; }
    });
    if (!found) { add(name, NOT_THERE); continue; }
    const info = fromFiles(found);
    add(name, !info ? 'no license file' : info.tier === 'permissive' ? null : info.id === 'unrecognised' ? 'license text not recognised' : info.id);
  }
}

// ---- All together ----

const SKIP = new Set(['.git', '.rogue', '.cache', 'vendor', 'testdata']);

/** Check every package installed inside the app folder. Ecosystems the app does not use are left out. */
export function packageLicenses(root: string): PackageReport[] {
  const found = new Map<Ecosystem, { seen: Map<string, string | null>; missing: string[] }>();
  const of = (e: Ecosystem) => { let f = found.get(e); if (!f) { f = { seen: new Map(), missing: [] }; found.set(e, f); } return f; };
  const adder = (e: Ecosystem) => (name: string, problem: string | null): void => { of(e).seen.set(name, problem); };
  const wants: [Ecosystem, string][] = [];

  const walk = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === 'node_modules') npm(p, adder('npm'));
        else if (e.name.endsWith('.dist-info')) python(p, adder('Python'));
        else if (!SKIP.has(e.name)) walk(p);
      } else if (e.isFile() && !p.includes('site-packages')) {
        const raw = /^(package\.json|go\.mod|pyproject\.toml|requirements[\w.-]*\.txt)$/.test(e.name) ? readPlain(p)?.toString('utf8') : undefined;
        if (raw === undefined) continue;
        if (e.name === 'go.mod') go(root, dir, raw, adder('Go'));
        else if (e.name === 'package.json') {
          try { const j = JSON.parse(raw) as Record<string, object | undefined>; if (Object.keys({ ...j.dependencies, ...j.devDependencies }).length) wants.push(['npm', p]); } catch { /* not ours to judge */ }
        } else if (e.name === 'pyproject.toml' ? /^\s*dependencies\s*=\s*\[\s*["'\n#]|^\[tool\.poetry\.dependencies\]/m.test(raw) : /^\s*[A-Za-z0-9]/m.test(raw)) wants.push(['Python', p]);
      }
    }
  };
  if (existsSync(root)) walk(root);
  for (const [e, file] of wants) if (of(e).seen.size === 0) of(e).missing.push(relative(root, file));

  return [...found].map(([ecosystem, { seen, missing }]) => ({
    ecosystem, checked: [...seen.values()].filter((v) => v !== NOT_THERE).length, missing,
    flagged: [...seen].filter(([, v]) => v !== null).map(([n, v]) => `${n}: ${v}`).sort(),
  }));
}
