/**
 * Terminal notifications (iTerm2, Kitty, Ghostty, and raw terminal bell).
 *
 * Escape sequences are wrapped for tmux / GNU screen passthrough when inside a multiplexer,
 * except raw BEL which tmux handles natively as a window bell.
 */

import { runHooks } from './hooks.js';

export type TerminalKind = 'iterm2' | 'kitty' | 'ghostty' | 'bell' | 'none';

const ESC = '\x1b';
const BEL = '\x07';
const ST = `${ESC}\\`;

export function detectTerminal(env: NodeJS.ProcessEnv = process.env): TerminalKind {
  if (env.KITTY_WINDOW_ID || env.TERM === 'xterm-kitty') return 'kitty';
  if (env.GHOSTTY_RESOURCES_DIR || env.TERM_PROGRAM === 'ghostty') return 'ghostty';
  if (env.TERM_PROGRAM === 'iTerm.app' || env.LC_TERMINAL === 'iTerm2') return 'iterm2';
  if (env.TERM_PROGRAM === 'Apple_Terminal' || env.TMUX || env.TERM) return 'bell';
  return 'none';
}

/** Wrap an OSC sequence in tmux or GNU screen DCS passthrough so the outer terminal sees it. */
export function wrapMultiplexer(seq: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.TMUX) return `${ESC}Ptmux;${seq.replaceAll(ESC, ESC + ESC)}${ST}`;
  if (env.STY) return `${ESC}P${seq}${ST}`;
  return seq;
}

/** Strip control characters from notification text so untrusted strings cannot break out of OSC. */
const safe = (s: string): string => s.replace(/[\x00-\x1f\x7f]/g, ' ').trim();

/** Build the terminal escape sequence for a notification, or null when nothing can be sent. */
export function notificationSequence(
  message: string,
  title = 'Rogue Code',
  kind: TerminalKind = detectTerminal(),
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const cleanTitle = safe(title) || 'Rogue Code';
  const cleanMsg = safe(message);
  if (!cleanMsg && kind !== 'bell') return null;

  switch (kind) {
    case 'iterm2':
      return wrapMultiplexer(`${ESC}]9;${cleanTitle}: ${cleanMsg}${BEL}`, env);
    case 'kitty': {
      const id = Math.floor(Math.random() * 10_000);
      return [
        wrapMultiplexer(`${ESC}]99;i=${id}:d=0:p=title;${cleanTitle}${ST}`, env),
        wrapMultiplexer(`${ESC}]99;i=${id}:p=body;${cleanMsg}${ST}`, env),
        wrapMultiplexer(`${ESC}]99;i=${id}:d=1:a=focus;${ST}`, env),
      ].join('');
    }
    case 'ghostty':
      return wrapMultiplexer(`${ESC}]777;notify;${cleanTitle};${cleanMsg}${BEL}`, env);
    case 'bell':
      // Raw BEL: inside tmux this triggers tmux's bell-action instead of getting swallowed in DCS.
      return BEL;
    default:
      return null;
  }
}

export interface NotifyOptions {
  title?: string;
  env?: NodeJS.ProcessEnv;
  isTTY?: boolean;
  write?: (data: string) => void;
}

/** Send a terminal notification when running interactively. Silent no-op otherwise. */
export function notify(message: string, options: NotifyOptions = {}): boolean {
  const env = options.env ?? process.env;
  if (env.ROGUE_NO_NOTIFY === '1') return false;
  const tty = options.isTTY ?? Boolean(process.stdout.isTTY);
  if (!tty) return false;
  const seq = notificationSequence(message, options.title, detectTerminal(env), env);
  if (!seq) return false;
  const write = options.write ?? ((data: string) => { process.stdout.write(data); });
  try {
    write(seq);
    if (!options.write) void runHooks({ event: 'Notification', message });
    return true;
  } catch {
    return false;
  }
}
