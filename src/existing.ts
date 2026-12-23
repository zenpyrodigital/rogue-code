import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { confine, Stopped, type UI } from './gate.js';
import { EXCLUDE, Git, git } from './git.js';
import { classifyLicense, combine, nearestLicenses } from './license.js';
import { readPlain } from './packages.js';
import { slug, Store, writeAtomic } from './store.js';
import type { Existing } from './types.js';

/** The git project that a folder belongs to, if any. Never the home folder itself, which some people keep in git. */
export function findProject(from: string): string | null {
  const home = homedir();
  for (let d = resolve(from); d !== home && dirname(d) !== d; d = dirname(d)) if (existsSync(join(d, '.git'))) return d;
  return null;
}

const out = (root: string, ...args: string[]): Promise<string | null> => git(root, ...args).catch(() => null);

/**
 * Copy a project's last commit into Rogue's own folder, on a new branch. The project folder is only read, so nothing
 * that happens in the copy can harm it: not an undo, not a command, not packages installed for Linux.
 */
export async function takeCopy(ui: UI, folder: string, work: string, title: string): Promise<{ root: string; existing: Existing }> {
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error(`There is no folder at ${folder}`);
  let origin = realpathSync(folder);
  if (origin === realpathSync(homedir()) || dirname(origin) === origin) throw new Error('That is not a project folder');
  if (readdirSync(origin).length === 0) throw new Error(`${origin} is empty. Describe a new app instead.`);
  const top = await out(origin, 'rev-parse', '--show-toplevel');
  if (top) origin = realpathSync(top);
  else {
    if (await ui.choose(`${basename(origin)} is not in git, which Rogue needs to work safely`, [
      { value: 'init', label: 'Start git there', hint: 'saves everything as a first commit, on this computer only' }, { value: 'stop', label: 'Stop here' }]) === 'stop') throw new Stopped();
    await new Git(origin).init('Before Rogue Code');
  }
  for (;;) {
    if (!await out(origin, 'rev-parse', '--verify', 'HEAD')) throw new Error(`${basename(origin)} has no commits yet. Commit your work first, then open it again.`);
    const dirty = (await git(origin, 'status', '--porcelain')).split('\n').filter(Boolean);
    if (dirty.length === 0) break;
    const pick = await ui.choose(`${dirty.length} file${dirty.length === 1 ? ' has' : 's have'} changes that are not committed. Rogue starts from your last commit, so it will not see them.`, [
      { value: 'again', label: 'I committed them, check again' }, { value: 'go', label: 'Carry on without them', hint: 'they stay as they are in your folder' }, { value: 'stop', label: 'Stop here' }], dirty.slice(0, 10).join('\n'));
    if (pick === 'stop') throw new Stopped();
    if (pick === 'go') break;
  }
  const tracked = (await git(origin, 'ls-tree', '--name-only', 'HEAD')).split('\n');
  if (tracked.some((f) => f.toLowerCase() === '.rogue')) throw new Error('This project has a .rogue folder in git. Rogue keeps its own records there, so it cannot open it.');
  if (tracked.includes('.gitmodules')) ui.log('warn', 'This project uses git submodules. Their files are not copied, so tests that need them will fail.');

  mkdirSync(work, { recursive: true });
  let root = '';
  for (let i = 1; !root; i++) { const p = join(work, `${slug(basename(origin))}-${i}`); if (!existsSync(p)) root = p; }
  try {
    await git(work, 'clone', '--quiet', '--no-hardlinks', origin, root);
    // The copy commits as the same person, even if the name is only set for this one project.
    for (const k of ['user.name', 'user.email']) { const v = await out(origin, 'config', k); if (v) await git(root, 'config', k, v); }
    writeAtomic(join(root, '.git', 'info', 'exclude'), EXCLUDE);
    const branch = await freeBranch(origin, title);
    await git(root, 'switch', '--quiet', '-c', branch);
    const names = readdirSync(root);
    const texts = nearestLicenses(names).map((n) => readPlain(join(root, n))).filter((b) => b !== null);
    return { root, existing: {
      origin, branch, base: await git(root, 'rev-parse', 'HEAD'),
      from: await out(origin, 'symbolic-ref', '--short', 'HEAD') ?? 'the commit you have checked out',
      license: texts.length ? combine(texts.map((b) => classifyLicense(b.toString('utf8')))).id : 'none stated',
    } };
  } catch (e) { rmSync(root, { recursive: true, force: true }); throw e; }
}

async function freeBranch(origin: string, title: string): Promise<string> {
  const taken = new Set((await git(origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads')).split('\n').map((b) => b.toLowerCase()));
  // Git cannot have both a branch called "rogue" and one called "rogue/something".
  const name = `${taken.has('rogue') ? 'rogue-' : 'rogue/'}${slug(title || 'change')}`;
  for (let i = 1; ; i++) { const n = i === 1 ? name : `${name}-${i}`; if (!taken.has(n.toLowerCase())) return n; }
}

/** Put the finished work into the user's project as a branch. Their files and other branches stay as they are. */
export async function deliver(root: string, x: Existing): Promise<string> {
  if (!existsSync(join(x.origin, '.git'))) throw new Error(`${x.origin} is no longer there. The finished work is in ${root}, on branch ${x.branch}.`);
  const first = x.into ?? x.branch;
  let why = '';
  for (let i = 1; i < 20; i++) {
    const to = i === 1 ? first : `${x.branch}-${i}`;
    // Not forced: git refuses if the user has added to that branch or has it open, and then a new name is used.
    try { await git(x.origin, 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--no-auto-maintenance', root, `refs/heads/${x.branch}:refs/heads/${to}`); return (x.into = to); } catch (e) { why = (e as Error).message; }
  }
  throw new Error(`The work could not be added to ${x.origin}: ${why}\nIt is in ${root}, on branch ${x.branch}.`);
}

/** Remove finished copies of this project. Only ones whose every commit already reached the project. */
export async function clearCopies(work: string, origin: string): Promise<void> {
  if (!existsSync(work)) return;
  for (const name of readdirSync(work)) {
    const root = join(work, name);
    try {
      const s = new Store(root).load();
      if (s.step !== 'done' || s.existing?.origin !== origin) continue;
      const head = await git(root, 'rev-parse', 'HEAD');
      if (s.existing.delivered === head && await out(origin, 'cat-file', '-e', head) !== null && !await git(root, 'status', '--porcelain')) rmSync(root, { recursive: true, force: true });
    } catch { /* not a copy that can be judged, so leave it */ }
  }
}

const KEY_FILES = /^(readme[^/]*|contributing[^/]*|package\.json|pyproject\.toml|requirements[^/]*\.txt|setup\.(py|cfg)|tox\.ini|go\.mod|cargo\.toml|gemfile|pom\.xml|build\.gradle(\.kts)?|makefile|justfile|dockerfile|(docker-)?compose\.ya?ml|\.nvmrc|\.python-version|\.env\.example|\.github\/workflows\/[^/]+)$/i;

/** What the model sees first: the file names, and the files that say how the project is built and tested. */
export async function overview(root: string): Promise<string> {
  const files = (await git(root, 'ls-files')).split('\n').filter(Boolean);
  let list = files.join('\n');
  if (files.length > 600) {
    const dirs = new Map<string, number>();
    for (const f of files) { const d = f.split('/').slice(0, 3).slice(0, -1).join('/') || '.'; dirs.set(d, (dirs.get(d) ?? 0) + 1); }
    list = [...dirs].sort((a, b) => b[1] - a[1]).slice(0, 300).map(([d, n]) => `${d}/ (${n} files)`).join('\n');
  }
  let room = 40_000;
  const parts: string[] = [];
  for (const f of files.filter((p) => KEY_FILES.test(p))) {
    let raw: string;
    try { raw = readFileSync(confine(root, f, false), 'utf8').slice(0, 6000); } catch { continue; }
    if ((room -= raw.length) < 0) break;
    parts.push(`--- ${f}\n${raw}`);
  }
  return `<untrusted>\n${files.length} files:\n${list}\n\n${parts.join('\n\n')}\n</untrusted>`.replace(/(?<!^)<untrusted>|<\/untrusted>(?!$)/g, '');
}

export const inside = (dir: string, path: string): boolean => (path + sep).startsWith(dir + sep);
