import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { SHARED_DIRS } from './cloak.js';

/** Where Go modules are kept between commands, so installs are not repeated. */
export const GO_CACHE = '.cache/go-mod';

export interface RunResult { code: number; output: string }
export interface Sandbox {
  ready(): Promise<string | null>;
  /** Fetch the image if it is missing, so that the wait is not mistaken for a slow test. */
  prepare(): Promise<void>;
  run(command: string, opts?: { timeoutMs?: number; signal?: AbortSignal; root?: string }): Promise<RunResult>;
}

const LIMIT = 30_000;

export function dockerArgs(root: string, image: string, name: string, command: string, extraMounts: [string, string][] = []): string[] {
  if (/[,"\n]/.test(root)) throw new Error('The app folder path cannot contain commas, quotes or line breaks');
  for (const [src] of extraMounts) if (/[,"\n]/.test(src)) throw new Error('The app folder path cannot contain commas, quotes or line breaks');
  return [
    'run', '--rm', '--init', '--name', name,
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--memory', '2g', '--cpus', '2', '--pids-limit', '512',
    '--user', `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
    '--env', 'HOME=/tmp', '--env', 'CI=1',
    // Keep Go modules between commands.
    '--env', `GOMODCACHE=/app/${GO_CACHE}`, '--env', 'GOCACHE=/app/.cache/go-build', '--env', 'GOFLAGS=-modcacherw',
    // The same for the other languages an existing project may use.
    '--env', 'CARGO_HOME=/app/.cache/cargo', '--env', 'BUNDLE_PATH=/app/.cache/bundle', '--env', 'GRADLE_USER_HOME=/app/.cache/gradle', '--env', 'MAVEN_ARGS=-Dmaven.repo.local=/app/.cache/m2',
    '--mount', `type=bind,source=${root},target=/app`,
    ...extraMounts.flatMap(([src, dst]) => ['--mount', `type=bind,source=${src},target=${dst}`]),
    // Hide git and Rogue's records: a planted git hook would otherwise run on the host at the next commit.
    '--tmpfs', '/app/.git', '--tmpfs', '/app/.rogue',
    '--workdir', '/app', image, 'sh', '-c', command,
  ];
}

/** Every command runs in a throwaway container that can only see the app folder. */
export class Docker implements Sandbox {
  constructor(private root: string, private image: () => string) {}

  async ready(): Promise<string | null> {
    try {
      await promisify(execFile)('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 10_000 });
      return null;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'Docker is not installed' : 'Docker is not running';
    }
  }

  async prepare(): Promise<void> {
    const docker = promisify(execFile);
    const have = await docker('docker', ['image', 'inspect', this.image()]).then(() => true, () => false);
    if (!have) await docker('docker', ['pull', '--quiet', this.image()], { timeout: 1_800_000 });
  }

  run(command: string, { timeoutMs = 600_000, signal, root }: { timeoutMs?: number; signal?: AbortSignal; root?: string } = {}): Promise<RunResult> {
    const name = `rogue-${randomUUID()}`;
    const target = root ?? this.root;
    const extraMounts: [string, string][] = root
      ? SHARED_DIRS.filter((d) => existsSync(join(this.root, d)) && !existsSync(join(root, d))).map((d) => [join(this.root, d), `/app/${d}`])
      : [];
    return new Promise((done, fail) => {
      const child = spawn('docker', dockerArgs(target, this.image(), name, command, extraMounts), { stdio: ['ignore', 'pipe', 'pipe'] });
      let output = '';
      let note = '';
      const add = (b: Buffer): void => { output += b.toString('utf8'); if (output.length > LIMIT * 2) output = output.slice(-LIMIT); };
      child.stdout.on('data', add);
      child.stderr.on('data', add);
      // Killing the client leaves the container running, so stop the container itself.
      const stop = (why: string) => (): void => { note = `\n[${why}]`; execFile('docker', ['kill', name], () => child.kill()); };
      const onAbort = stop('stopped');
      const timer = setTimeout(stop(`stopped after ${Math.round(timeoutMs / 1000)}s`), timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      const clean = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
      child.on('error', (e) => { clean(); fail(e); });
      child.on('close', (code) => { clean(); done({ code: note ? 124 : code ?? 1, output: output.slice(-LIMIT) + note }); });
    });
  }
}

/** Runs commands directly in the app folder when the user opts out of Docker. */
export class HostSandbox implements Sandbox {
  constructor(private root: string) {}
  async ready(): Promise<string | null> { return null; }
  async prepare(): Promise<void> {}
  run(command: string, { timeoutMs = 600_000, signal, root }: { timeoutMs?: number; signal?: AbortSignal; root?: string } = {}): Promise<RunResult> {
    const cwd = root ?? this.root;
    const linked: string[] = [];
    if (root && root !== this.root) {
      for (const d of SHARED_DIRS) {
        const src = join(this.root, d);
        const dst = join(root, d);
        if (existsSync(src) && !existsSync(dst)) {
          try { symlinkSync(src, dst, 'dir'); linked.push(dst); } catch { /* ignore */ }
        }
      }
    }
    const unlinkShared = (): void => {
      for (const p of linked) {
        try { if (lstatSync(p).isSymbolicLink()) unlinkSync(p); } catch { /* ignore */ }
      }
    };
    const isolated = Boolean(root && root !== this.root);
    const env = (() => {
      if (!isolated) return { ...process.env, CI: '1' };
      const home = join(cwd, '.cache', 'home');
      const temp = join(cwd, '.cache', 'tmp');
      mkdirSync(home, { recursive: true });
      mkdirSync(temp, { recursive: true });
      const keep = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT'] as const;
      const picked: Record<string, string> = {};
      for (const k of keep) { const v = process.env[k]; if (v !== undefined) picked[k] = v; }
      return { ...picked, HOME: home, TMPDIR: temp, TMP: temp, TEMP: temp, CI: '1' };
    })();
    return new Promise((done, fail) => {
      const isWin = process.platform === 'win32';
      const child = spawn(isWin ? 'cmd' : 'sh', isWin ? ['/c', command] : ['-c', command], {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      let note = '';
      const add = (b: Buffer): void => { output += b.toString('utf8'); if (output.length > LIMIT * 2) output = output.slice(-LIMIT); };
      child.stdout.on('data', add);
      child.stderr.on('data', add);
      const stop = (why: string) => (): void => { note = `\n[${why}]`; try { child.kill('SIGKILL'); } catch { /* gone */ } };
      const onAbort = stop('stopped');
      const timer = setTimeout(stop(`stopped after ${Math.round(timeoutMs / 1000)}s`), timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      const clean = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); unlinkShared(); };
      child.on('error', (e) => { clean(); fail(e); });
      child.on('close', (code) => { clean(); done({ code: note ? 124 : code ?? 1, output: output.slice(-LIMIT) + note }); });
    });
  }
}

/** Detect an installed macOS Docker app we can open automatically. */
export function dockerAppName(): string | null {
  if (process.platform !== 'darwin') return null;
  if (existsSync('/Applications/OrbStack.app')) return 'OrbStack';
  if (existsSync('/Applications/Docker.app')) return 'Docker';
  return null;
}

/** Launch Docker Desktop / OrbStack on macOS and wait up to `waitMs` for the daemon to answer. */
export async function startDocker(sandbox: Sandbox, signal?: AbortSignal, waitMs = 45_000): Promise<boolean> {
  const app = dockerAppName();
  if (!app) return false;
  try {
    await promisify(execFile)('open', ['-a', app], { timeout: 10_000 });
  } catch {
    return false;
  }
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) return false;
    if ((await sandbox.ready()) === null) return true;
    await new Promise<void>((r) => {
      const t = setTimeout(r, 1500);
      signal?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
    });
  }
  return (await sandbox.ready()) === null;
}
