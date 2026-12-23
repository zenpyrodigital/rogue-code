import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

/** Where Go modules are kept between commands, so installs are not repeated. */
export const GO_CACHE = '.cache/go-mod';

export interface RunResult { code: number; output: string }
export interface Sandbox {
  ready(): Promise<string | null>;
  /** Fetch the image if it is missing, so that the wait is not mistaken for a slow test. */
  prepare(): Promise<void>;
  run(command: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<RunResult>;
}

const LIMIT = 30_000;

export function dockerArgs(root: string, image: string, name: string, command: string): string[] {
  if (/[,"\n]/.test(root)) throw new Error('The app folder path cannot contain commas, quotes or line breaks');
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

  run(command: string, { timeoutMs = 600_000, signal }: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<RunResult> {
    const name = `rogue-${randomUUID()}`;
    return new Promise((done, fail) => {
      const child = spawn('docker', dockerArgs(this.root, this.image(), name, command), { stdio: ['ignore', 'pipe', 'pipe'] });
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
