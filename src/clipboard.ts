/**
 * Clipboard helper: native clipboard locally (pbcopy / wl-copy / xclip / xsel / clip.exe),
 * tmux paste buffer when in tmux, and OSC 52 escape sequence fallback over SSH.
 */
import { spawnSync } from 'node:child_process';
import { wrapMultiplexer } from './notify.js';

export type ClipboardMethod = 'native' | 'tmux' | 'osc52' | 'none';

/** Build an OSC 52 clipboard escape sequence, wrapped for tmux/screen passthrough if needed. */
export function osc52(text: string, env: NodeJS.ProcessEnv = process.env): string {
  const b64 = Buffer.from(text, 'utf8').toString('base64');
  return wrapMultiplexer(`\x1b]52;c;${b64}\x07`, env);
}

function tryExec(cmd: string, args: string[], input: string): boolean {
  try {
    const r = spawnSync(cmd, args, { input, encoding: 'utf8', stdio: ['pipe', 'ignore', 'ignore'], timeout: 2000 });
    return r.status === 0;
  } catch {
    return false;
  }
}

export interface CopyOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  isTTY?: boolean;
  write?: (data: string) => void;
  exec?: (cmd: string, args: string[], input: string) => boolean;
}

/** Copy text to the system clipboard (or terminal via OSC 52 over SSH). */
export function copyToClipboard(text: string, options: CopyOptions = {}): { ok: boolean; via: ClipboardMethod } {
  if (!text) return { ok: false, via: 'none' };
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const exec = options.exec ?? tryExec;

  // Local machine (not SSH): native clipboard utility is most reliable.
  if (!env.SSH_CONNECTION) {
    if (platform === 'darwin' && exec('pbcopy', [], text)) return { ok: true, via: 'native' };
    if (platform === 'win32' && exec('clip', [], text)) return { ok: true, via: 'native' };
    if (platform === 'linux') {
      if (env.WAYLAND_DISPLAY && exec('wl-copy', [], text)) return { ok: true, via: 'native' };
      if (exec('xclip', ['-selection', 'clipboard'], text)) return { ok: true, via: 'native' };
      if (exec('xsel', ['--clipboard', '--input'], text)) return { ok: true, via: 'native' };
    }
  }

  // Inside tmux: load the tmux paste buffer too.
  if (env.TMUX) {
    const args = env.LC_TERMINAL === 'iTerm2' ? ['load-buffer', '-'] : ['load-buffer', '-w', '-'];
    if (exec('tmux', args, text)) {
      if (options.isTTY ?? process.stdout.isTTY) {
        try { (options.write ?? ((s) => { process.stdout.write(s); }))(osc52(text, env)); } catch { /* ignore */ }
      }
      return { ok: true, via: 'tmux' };
    }
  }

  // Fallback: raw OSC 52 sequence to stdout when running in a TTY.
  if (options.isTTY ?? process.stdout.isTTY) {
    try {
      (options.write ?? ((s) => { process.stdout.write(s); }))(osc52(text, env));
      return { ok: true, via: 'osc52' };
    } catch {
      return { ok: false, via: 'none' };
    }
  }

  return { ok: false, via: 'none' };
}
