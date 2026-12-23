import { chmodSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmdirSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { confine, type UI } from './gate.js';
import { EXCLUDE, Git, git, gitBytes } from './git.js';
import { classifyLicense, combine, nearestLicenses } from './license.js';
import { readPlain } from './packages.js';
import { isEmpty, slug, Store, writeAtomic } from './store.js';
import type { Existing } from './types.js';

/** The git project that a folder belongs to, if any. Never the home folder itself, which some people keep in git. */
export function findProject(from: string): string | null {
  const home = homedir();
  for (let d = resolve(from); d !== home && dirname(d) !== d; d = dirname(d)) if (existsSync(join(d, '.git'))) return d;
  return null;
}

/** The project someone is in: a git project, or any folder with files of its own. Null for an empty folder or one that only holds folders. */
export function projectAt(from: string): string | null {
  const dir = resolve(from);
  const top = findProject(dir);
  if (top) return top === dir && isEmpty(dir) ? null : top;
  if (dir === homedir() || dirname(dir) === dir) return null;
  try { return readdirSync(dir, { withFileTypes: true }).some((e) => e.isFile() && !e.name.startsWith('.')) ? dir : null; } catch { return null; }
}

const MAX_COUNT = 20_000;
const MAX_BYTES = 1024 ** 3;
/** Never copied unless the project itself keeps them in git: secrets, and what was installed for this computer. */
const LEAVE_OUT = [...EXCLUDE.split('\n').filter(Boolean), '.env.*', '!.env.example', '!.env.sample', '!.env.template'];

const read = (p: string): Buffer | null => { try { return lstatSync(p).isFile() ? readFileSync(p) : null; } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT' || (e as NodeJS.ErrnoException).code === 'ENOTDIR') return null; throw e; } };
const same = (a: Buffer | null, b: Buffer | null): boolean => (a && b ? a.equals(b) : a === b);

/** The project's files as they are now, saved or not. What it ignores is left out. The project's own git is only read. */
async function listFiles(root: string, origin: string): Promise<string[]> {
  const where = existsSync(join(origin, '.git')) ? [] : [`--git-dir=${join(root, '.git')}`, `--work-tree=${origin}`];
  const all = await git(origin, ...where, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', ...LEAVE_OUT.flatMap((p) => ['-x', p]));
  return [...new Set(all.split('\0'))].filter((p) => p && !/(^|\/)\.git(\/|$)|^\.rogue(\/|$)/i.test(p));
}

/** Bring the copy up to date with the user's folder. Says whether anything was different. */
export async function mirror(root: string, origin: string): Promise<boolean> {
  const files = await listFiles(root, origin);
  if (files.length > MAX_COUNT) throw new Error(`${origin} has more than ${MAX_COUNT} files. Start Rogue in the project's own folder, or list what does not belong to it in .gitignore.`);
  const touched: string[] = [];
  const seen = new Set<string>();
  let bytes = 0;
  for (const f of files) {
    const from = join(origin, f);
    const to = join(root, f);
    const st = lstatSync(from, { throwIfNoEntry: false });
    // Folders here are git repositories of their own, such as submodules.
    if (!st || !(st.isFile() || st.isSymbolicLink())) continue;
    seen.add(f);
    if ((bytes += st.size) > MAX_BYTES) throw new Error(`${origin} is larger than 1 GB. List large files that are not code in .gitignore, then try again.`);
    const old = lstatSync(to, { throwIfNoEntry: false });
    if (st.isSymbolicLink()) {
      const link = readlinkSync(from);
      if (old?.isSymbolicLink() && readlinkSync(to) === link) continue;
      rmSync(to, { recursive: true, force: true });
      mkdirSync(dirname(to), { recursive: true });
      symlinkSync(link, to);
    } else {
      if (old?.isFile() && old.size === st.size && (old.mode & 0o100) === (st.mode & 0o100) && same(readFileSync(from), readFileSync(to))) continue;
      if (old) rmSync(to, { recursive: true, force: true });
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(from, to, constants.COPYFILE_FICLONE);
      chmodSync(to, st.mode & 0o100 ? 0o755 : 0o644);
    }
    touched.push(f);
  }
  for (const f of (await git(root, 'ls-files', '-z')).split('\0')) {
    if (!f || seen.has(f) || lstatSync(join(origin, f), { throwIfNoEntry: false })) continue;
    rmSync(join(root, f), { force: true });
    touched.push(f);
  }
  if (touched.length) {
    const list = join(root, '.git', 'rogue-files');
    writeAtomic(list, touched.join('\0'));
    await git(root, '--literal-pathspecs', 'add', '-A', '-f', `--pathspec-from-file=${list}`, '--pathspec-file-nul');
  }
  return touched.length > 0;
}

/**
 * Start work on a folder. Edits are made and tested in a copy, and each one that passes is written to the folder.
 * So a failed try, a command or packages installed for Linux never reach the user's files, and nor does an undo.
 */
export async function openProject(ui: UI, folder: string, work: string): Promise<{ root: string; existing: Existing }> {
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error(`There is no folder at ${folder}`);
  const at = realpathSync(folder);
  const origin = findProject(at) ?? at;
  if (origin === realpathSync(homedir()) || dirname(origin) === origin) throw new Error('That is not a project folder');
  if (isEmpty(origin)) throw new Error(`${origin} is empty. Describe a new app instead.`);

  mkdirSync(work, { recursive: true });
  let root = '';
  for (let i = 1; !root; i++) { const p = join(work, `${slug(basename(origin))}-${i}`); if (!existsSync(p)) root = p; }
  try {
    mkdirSync(root);
    await git(root, 'init', '-q');
    writeAtomic(join(root, '.git', 'info', 'exclude'), EXCLUDE);
    // Keep every byte as it is, whatever the project's or the user's git settings say.
    writeAtomic(join(root, '.git', 'info', 'attributes'), '* -text -filter -ident -working-tree-encoding\n');
    await mirror(root, origin);
    const base = await new Git(root).commit('The project before this change');
    if (existsSync(join(origin, '.gitmodules'))) ui.log('warn', 'This project uses git submodules. Rogue does not work on those, so tests that need them will fail.');
    const secrets = readdirSync(origin).filter((f) => /^\.env(\.|$)/.test(f) && !existsSync(join(root, f)));
    if (secrets.length) ui.log('info', `Rogue does not read ${secrets.join(', ')}, and tests run without ${secrets.length === 1 ? 'it' : 'them'}.`);
    const texts = nearestLicenses(readdirSync(root)).map((n) => readPlain(join(root, n))).filter((b) => b !== null);
    return { root, existing: {
      origin, focus: relative(origin, at), base, landed: base, landings: [], mark: { landings: 0, tasks: 0, borrowed: [] },
      license: texts.length ? combine(texts.map((b) => classifyLicense(b.toString('utf8')))).id : 'none stated',
    } };
  } catch (e) { rmSync(root, { recursive: true, force: true }); throw e; }
}

export const landedFiles = async (root: string, from: string, to: string): Promise<string[]> =>
  (await git(root, 'diff', '--no-renames', '--no-ext-diff', '--name-only', '-z', from, to)).split('\0').filter(Boolean);

/** Write what changed between two commits of the copy into the user's folder. If they edited the same file, combine the two or ask. */
export async function land(ui: UI, root: string, origin: string, from: string, to: string): Promise<string[]> {
  if (!existsSync(origin)) throw new Error(`${origin} is no longer there. The finished work is in ${root}.`);
  const written: string[] = [];
  const entry = async (sha: string, f: string): Promise<{ mode: string; data: Buffer } | null> => {
    const line = await git(root, '--literal-pathspecs', 'ls-tree', sha, '--', f);
    return /^\d+ blob /.test(line) ? { mode: line.slice(0, 6), data: await gitBytes(root, 'cat-file', 'blob', line.split(/\s/)[2]!) } : null;
  };
  for (const f of await landedFiles(root, from, to)) {
    const [old, next] = [await entry(from, f), await entry(to, f)];
    const place = lstatSync(join(origin, f), { throwIfNoEntry: false });
    if ([old, next].some((e) => e?.mode === '120000') || (place && !place.isFile())) { ui.log('warn', `Left ${f} alone, because it is a link or a folder`); continue; }
    // Refuses anything that would end up outside the folder or in its git data.
    let path: string;
    try { path = confine(origin, f, false); } catch (e) { ui.log('warn', `Left ${f} alone: ${(e as Error).message}`); continue; }
    const now = read(path);
    let data = next?.data ?? null;
    if (same(now, data) && (!next || !place || (next.mode === '100755') === !!(place.mode & 0o100))) continue;
    if (!same(now, old?.data ?? null) && !same(now, data)) {
      const both = now && old && data ? await merge(root, now, old.data, data) : null;
      if (both) { data = both; ui.log('info', `You edited ${f} too. Both changes are in it.`); }
      else if (await ui.choose(`You changed ${f} while Rogue worked on it, in the same place`, [
        { value: 'mine', label: 'Keep my version' }, { value: 'rogue', label: data ? "Use Rogue's version" : 'Delete it, as Rogue did' }]) === 'mine') continue;
    }
    if (data) {
      mkdirSync(dirname(path), { recursive: true });
      const mode = place ? place.mode & 0o777 : 0o644;
      const exec = next!.mode === '100755';
      writeAtomic(path, data, exec ? mode | 0o111 : mode & ~0o111);
    } else {
      rmSync(path, { force: true });
      for (let d = dirname(path); d !== origin && inside(origin, d) && readdirSync(d).length === 0; d = dirname(d)) rmdirSync(d);
    }
    written.push(f);
  }
  return written;
}

/** Both edits of a file in one, or null if they touch the same lines. */
async function merge(root: string, mine: Buffer, base: Buffer, theirs: Buffer): Promise<Buffer | null> {
  const at = ['mine', 'base', 'theirs'].map((n) => join(root, '.git', `rogue-${n}`));
  [mine, base, theirs].forEach((b, i) => writeAtomic(at[i]!, b));
  try { return await gitBytes(root, 'merge-file', '-p', ...at); } catch { return null; } finally { for (const p of at) rmSync(p, { force: true }); }
}

/** Remove finished copies of this project, once everything in them has reached the user's folder. */
export async function clearCopies(work: string, origin: string): Promise<void> {
  if (!existsSync(work)) return;
  for (const name of readdirSync(work)) {
    const root = join(work, name);
    try {
      const s = new Store(root).load();
      if (s.step === 'done' && s.existing?.origin === origin && s.existing.landed === await git(root, 'rev-parse', 'HEAD')) rmSync(root, { recursive: true, force: true });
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
