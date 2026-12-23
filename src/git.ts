import { execFile } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { writeAtomic } from './store.js';

const run = promisify(execFile);

export class Git {
  constructor(private root: string) {}

  private async git(...args: string[]): Promise<string> {
    const { stdout } = await run('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'commit.gpgsign=false', ...args],
      { cwd: this.root, maxBuffer: 64 * 1024 * 1024 });
    return stdout.trim();
  }

  async init(): Promise<void> {
    if (existsSync(join(this.root, '.git'))) return;
    await this.git('init', '-q');
    writeAtomic(join(this.root, '.git', 'info', 'exclude'), '.rogue/\nnode_modules/\n.venv/\n.cache/\n.DS_Store\n.env\n');
    await this.commit('Start project with Rogue Code');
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

  head(): Promise<string> { return this.git('rev-parse', 'HEAD'); }

  /** Undo everything since `sha`. Ignored files, such as .env and installed packages, stay. */
  async rollback(sha: string): Promise<void> {
    this.checkNested();
    await this.git('reset', '-q', '--hard', sha);
    await this.git('clean', '-qfd');
  }
}
