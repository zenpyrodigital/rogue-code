/**
 * Prevents macOS from idling to sleep while Rogue is working.
 *
 * Spawns `caffeinate -i -t 300` and refreshes it every 4 minutes while work is active.
 * Because caffeinate carries its own timeout, an ungraceful SIGKILL never leaves an orphan
 * holding the machine awake forever. No-op outside macOS.
 */
import { spawn as nodeSpawn, type ChildProcess } from 'node:child_process';

const TIMEOUT_SECONDS = 300;
const REFRESH_MS = 4 * 60 * 1000;

export interface SleepDeps {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  spawn?: typeof nodeSpawn;
}

export class SleepGuard {
  private refs = 0;
  private proc: ChildProcess | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private hooked = false;
  private platform: NodeJS.Platform;
  private env: NodeJS.ProcessEnv;
  private spawnFn: typeof nodeSpawn;

  constructor(deps: SleepDeps = {}) {
    this.platform = deps.platform ?? process.platform;
    this.env = deps.env ?? process.env;
    this.spawnFn = deps.spawn ?? nodeSpawn;
  }

  get active(): boolean { return this.refs > 0; }

  start(): void {
    this.refs++;
    if (this.refs === 1) {
      this.spawn();
      this.scheduleRefresh();
    }
  }

  stop(): void {
    if (this.refs > 0) this.refs--;
    if (this.refs === 0) {
      this.clearRefresh();
      this.kill();
    }
  }

  forceStop(): void {
    this.refs = 0;
    this.clearRefresh();
    this.kill();
  }

  private enabled(): boolean {
    return this.platform === 'darwin' && this.env.ROGUE_NO_SLEEP_PREVENT !== '1';
  }

  private scheduleRefresh(): void {
    if (!this.enabled() || this.timer) return;
    this.timer = setInterval(() => {
      if (this.refs > 0) { this.kill(); this.spawn(); }
    }, REFRESH_MS);
    this.timer.unref();
  }

  private clearRefresh(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  private spawn(): void {
    if (!this.enabled() || this.proc) return;
    if (!this.hooked) {
      this.hooked = true;
      process.on('exit', () => this.forceStop());
    }
    try {
      const child = this.spawnFn('caffeinate', ['-i', '-t', String(TIMEOUT_SECONDS)], { stdio: 'ignore' });
      child.unref?.();
      this.proc = child;
      child.on('error', () => { if (this.proc === child) this.proc = null; });
      child.on('exit', () => { if (this.proc === child) this.proc = null; });
    } catch {
      this.proc = null;
    }
  }

  private kill(): void {
    if (!this.proc) return;
    const child = this.proc;
    this.proc = null;
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  }
}

const shared = new SleepGuard();
export const startPreventSleep = (): void => shared.start();
export const stopPreventSleep = (): void => shared.stop();
export const forceStopPreventSleep = (): void => shared.forceStop();
