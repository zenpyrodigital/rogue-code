import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { get } from './http.js';

/** What /update would install. */
export interface Update { label: string; apply(log: (s: string) => void): Promise<void> }

const windows = process.platform === 'win32';
/** Never stops to ask for a password: nobody could see the question. */
function run(cmd: string, args: string[], cwd: string, timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    // npm is a script on Windows, which needs a shell. Every argument here is fixed or checked.
    execFile(cmd, args, { cwd, timeout, shell: windows && cmd === 'npm', maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes' } }, (e, out, err) => {
      if (e) reject(new Error(`${cmd} ${args[0]} failed: ${(err || out || e.message).trim().split('\n').slice(-3).join('\n')}`)); else resolve(out.trim());
    });
  });
}

export function newer(a: string, b: string): boolean {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number)) as [number[], number[]];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
  return false;
}

const HOME = fileURLToPath(new URL('..', import.meta.url));

/** Look for a newer Rogue. Null means this is the latest. Throws, with the reason, if this copy cannot update itself. */
export async function findUpdate(root = HOME, registry = 'https://registry.npmjs.org'): Promise<Update | null> {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { name: string; version: string; private?: boolean };
  return existsSync(join(root, '.git')) ? fromGit(root) : fromNpm(root, pkg, registry);
}

async function fromGit(root: string): Promise<Update | null> {
  const git = (...args: string[]): Promise<string> => run('git', args, root, 60_000);
  const upstream = await git('rev-parse', '--abbrev-ref', '@{u}').catch(() => { throw new Error('This copy of Rogue is on a branch with nowhere to update from.'); });
  await git('fetch', '--quiet');
  const count = Number(await git('rev-list', '--count', 'HEAD..@{u}'));
  if (count === 0) return null;
  return {
    label: `${count} new change${count === 1 ? '' : 's'} from ${upstream}`,
    apply: async (log) => {
      if (await git('status', '--porcelain', '--untracked-files=no')) throw new Error(`The copy of Rogue in ${root} has changes that are not committed. Commit or undo them, then update.`);
      if (await git('rev-list', '--count', '@{u}..HEAD') !== '0') throw new Error(`The copy of Rogue in ${root} has its own commits. Bring them together with git first.`);
      const old = await git('rev-parse', 'HEAD');
      const build = async (from: string): Promise<void> => {
        if (await git('diff', '--name-only', from, 'HEAD', '--', 'package-lock.json')) { log('Installing packages'); await run('npm', ['ci'], root, 600_000); }
        log('Building');
        await run('npm', ['run', 'build'], root, 300_000);
      };
      log('Downloading');
      await git('merge', '--ff-only', '--quiet', '@{u}');
      try { await build(old); } catch (e) {
        const bad = await git('rev-parse', 'HEAD');
        await git('reset', '--keep', '--quiet', old);
        try { await build(bad); } catch { throw new Error(`${(e as Error).message}\nGoing back to the old version also failed. Run npm ci and npm run build in ${root}`); }
        throw new Error(`${(e as Error).message}\nRogue went back to the version you had.`);
      }
    },
  };
}

async function fromNpm(root: string, pkg: { name: string; version: string; private?: boolean }, registry: string): Promise<Update | null> {
  // Until this package is published, somebody else could own its name on npm. Never install by name before that.
  if (pkg.private) throw new Error('This copy of Rogue cannot update itself, because Rogue is not published yet.');
  const { version } = await get(`${registry}/${pkg.name}/latest`, {}, AbortSignal.timeout(15_000)) as { version?: unknown };
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('npm did not give a usable version');
  if (!newer(version, pkg.version)) return null;
  return {
    label: `version ${version} (you have ${pkg.version})`,
    apply: async (log) => {
      const global = await run('npm', ['root', '-g'], root, 30_000);
      if (!existsSync(global) || !(realpathSync(root) + sep).startsWith(realpathSync(global) + sep)) throw new Error(`Rogue was not installed with npm install -g. Update it the way you installed it, in ${dirname(root)}`);
      log('Installing');
      await run('npm', ['install', '-g', `${pkg.name}@${version}`], root, 600_000);
    },
  };
}
