import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { writeAtomic } from './store.js';

const run = promisify(execFile);

export const EXCLUDE = '.rogue/\nnode_modules/\n.venv/\n.cache/\n.DS_Store\n.env\n';

/** Run git without hooks, so that nothing in a project can start a program. */
export async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', ...args], { cwd, maxBuffer: 64 * 1024 * 1024 });
  return stdout.trimEnd();
}

export async function gitBytes(cwd: string, ...args: string[]): Promise<Buffer> {
  return (await run('git', args, { cwd, maxBuffer: 256 * 1024 * 1024, encoding: 'buffer' })).stdout;
}

export class Git {
  constructor(private root: string) {}

  private git(...args: string[]): Promise<string> { return git(this.root, ...args); }

  async init(message = 'Start project with Rogue Code'): Promise<void> {
    const file = join(this.root, '.git', 'info', 'exclude');
    if (!existsSync(join(this.root, '.git'))) await this.git('init', '-q');
    // An app may be built in a folder where git was only just started.
    else if (await this.head().then(() => true, () => false)) return;
    writeAtomic(file, `${existsSync(file) ? `${readFileSync(file, 'utf8').trimEnd()}\n` : ''}${EXCLUDE}`);
    await this.commit(message);
  }

  /** A nested repository can carry config that makes git run programs, so refuse to touch one. */
  private checkNested(dir = this.root): void {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name.toLowerCase() === '.git') {
        if (dir !== this.root) throw new Error(`Nested git repository in ${dir}: remove it to continue`);
      } else if (e.isDirectory() && !(dir === this.root && e.name === '.rogue')) this.checkNested(join(dir, e.name));
    }
  }

  async commit(message: string): Promise<string> {
    this.checkNested();
    await this.git('add', '-A');
    const who = await this.git('config', 'user.email').then(() => [], () => ['-c', 'user.name=Rogue Code', '-c', 'user.email=rogue@localhost']);
    await this.git(...who, 'commit', '-q', '--allow-empty', '-m', message);
    return this.head();
  }

  head(): Promise<string> { return this.git('rev-parse', '--verify', '-q', 'HEAD'); }

  /** After a trial run: undo changes to the project's files, and ignore whatever the run left behind. */
  async settle(): Promise<void> {
    const left = (await this.git('ls-files', '-z', '--others', '--exclude-standard', '--directory')).split('\0').filter(Boolean);
    const file = join(this.root, '.git', 'info', 'exclude');
    if (left.length) writeAtomic(file, `${readFileSync(file, 'utf8')}${left.map((p) => `/${p.replace(/[\\*?[\]]/g, '\\$&')}`).join('\n')}\n`);
    await this.git('reset', '-q', '--hard');
  }

  /** A file as it was at `sha`, or empty. */
  at(sha: string, path: string): Promise<string> { return this.git('show', `${sha}:${path}`).catch(() => ''); }
  changed(since: string, files: string[]): Promise<string> { return this.git('--literal-pathspecs', 'diff', '--stat=90', '--no-ext-diff', since, 'HEAD', '--', ...files); }

  /** Undo everything since `sha`. Ignored files, such as .env and installed packages, stay. */
  async rollback(sha: string): Promise<void> {
    this.checkNested();
    await this.git('reset', '-q', '--hard', sha);
    await this.git('clean', '-qfd');
  }
}
