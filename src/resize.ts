import { stripVTControlCharacters } from 'node:util';

const WIDE = /[\p{Emoji_Presentation}\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/u;
const width = (line: string): number => [...line].reduce((n, ch) => n + (WIDE.test(ch) ? 2 : 1), 0);

/** How many more rows `frame` takes up once the terminal has wrapped it to `columns`. */
export function wrappedRows(frame: string, columns: number): number {
  return stripVTControlCharacters(frame).split('\n').reduce((n, l) => n + Math.max(0, Math.ceil(width(l) / columns) - 1), 0);
}

const SETTLED_MS = 120;
/** Clears the window and its scrollback, and goes to the top left. */
const CLEAR = '\x1b[2J\x1b[3J\x1b[H';

/** Calls back once the window has stopped changing size and has been cleared. Returns how to stop listening. */
export type OnResized = (redraw: () => void) => () => void;

/**
 * When a window gets narrower, the terminal wraps what is on screen, but Ink erases only the rows it drew,
 * leaving a trail of old input bars. While the size is changing, this clears the extra rows. Some can still
 * have moved into the scrollback, so once it settles everything is cleared for a full redraw.
 * Call it before Ink's `render`, so that its resize listener runs before Ink's own.
 */
export function watchResize(out: NodeJS.WriteStream): OnResized {
  const write = out.write.bind(out) as (chunk: unknown, ...rest: unknown[]) => boolean;
  let frame = '';
  out.write = ((chunk: unknown, ...rest: unknown[]) => {
    if (typeof chunk === 'string') {
      // Ink erases the old frame and draws the new one in a single write. The input box's lines mark a frame.
      const erased = chunk.lastIndexOf('\x1b[G');
      if (chunk.includes('──') && chunk.includes('› ')) frame = chunk.slice(erased < 0 ? 0 : erased + 3);
      else if (erased >= 0) frame = '';
    }
    return write(chunk, ...rest);
  }) as typeof out.write;
  let last = out.columns;
  let redraw: (() => void) | undefined;
  let timer: NodeJS.Timeout | undefined;
  out.on('resize', () => {
    const extra = out.columns < last ? wrappedRows(frame, out.columns) : 0;
    last = out.columns;
    if (extra > 0) write('\x1b[2K\x1b[1A'.repeat(Math.min(extra, out.rows - 1)));
    clearTimeout(timer);
    timer = setTimeout(() => { if (redraw) { write(CLEAR); redraw(); } }, SETTLED_MS);
  });
  return (fn) => { redraw = fn; return () => { redraw = undefined; }; };
}
