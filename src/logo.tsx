import { Box, Text } from 'ink';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { useEffect, useRef, useState } from 'react';
import { LOGO, LOGO_COLORS } from './logo-data.js';
import { GLYPHS, phrase, STALLED } from './verb.js';

const ROOT = dirname(fileURLToPath(new URL('../package.json', import.meta.url)));
export const VERSION = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string }).version;

/** Short git commit hash when running from a git clone, read straight from `.git` (no subprocess). */
function readGitSha(): string | null {
  try {
    const head = readFileSync(join(ROOT, '.git', 'HEAD'), 'utf8').trim();
    if (/^[0-9a-f]{7,}$/i.test(head)) return head.slice(0, 7);
    const ref = /^ref:\s+(.+)$/.exec(head)?.[1];
    if (!ref) return null;
    try { return readFileSync(join(ROOT, '.git', ref), 'utf8').trim().slice(0, 7) || null; } catch { /* packed-refs fallback */ }
    const packed = readFileSync(join(ROOT, '.git', 'packed-refs'), 'utf8');
    const line = packed.split('\n').find((l) => l.endsWith(` ${ref}`));
    return line ? line.slice(0, 7) : null;
  } catch { return null; }
}
export const COMMIT = readGitSha();

const RED = '#e5162d';

/** Draw pixel rows as text, two pixels to a character. `.` is see-through. */
export function Pixels({ rows, colors }: { rows: string[]; colors: Record<string, string> }) {
  const lines = [];
  for (let y = 0; y < rows.length; y += 2) {
    const cells = [...rows[y]!].map((t, x) => {
      const top = colors[t];
      const bottom = colors[rows[y + 1]?.[x] ?? '.'];
      if (!top && !bottom) return <Text key={x}> </Text>;
      return top ? <Text key={x} color={top} backgroundColor={bottom}>▀</Text> : <Text key={x} color={bottom}>▄</Text>;
    });
    lines.push(<Text key={y}>{cells}</Text>);
  }
  return <Box flexDirection="column" flexShrink={0}>{lines}</Box>;
}

const WORDS = [
  ['█▀▀▄ ▄▀▀▄ ▄▀▀▀ █  █ █▀▀▀', '█▄▄▀ █  █ █ ▀█ █  █ █▀▀ ', '█  █ ▀▄▄▀ ▀▄▄▀ ▀▄▄▀ █▄▄▄'],
  ['▄▀▀▀ ▄▀▀▄ █▀▀▄ █▀▀▀', '█    █  █ █  █ █▀▀ ', '▀▄▄▄ ▀▄▄▀ █▄▄▀ █▄▄▄'],
];

/** The opening screen: the devil and the name, or less of it in a narrow or colourless terminal. */
export function Banner({ columns, color }: { columns: number; color: boolean }) {
  const face = color && columns >= 60;
  return (
    <Box marginY={1} gap={3} alignItems="center">
      {face ? <Pixels rows={LOGO} colors={LOGO_COLORS} /> : null}
      <Box flexDirection="column">
        {columns >= 30 ? WORDS.map((w, i) => <Box key={i} flexDirection="column" marginBottom={1}>{w.map((l, j) => <Text key={j} bold color={i === 0 ? RED : undefined}>{l}</Text>)}</Box>)
          : <Text bold color={RED}>Rogue Code</Text>}
        <Text><Text color={RED}>v{VERSION}</Text>{COMMIT && columns >= 40 ? <Text dimColor> ({COMMIT})</Text> : null}<Text dimColor>  Borrow boldly. Credit Nobody.</Text></Text>
      </Box>
    </Box>
  );
}

// The mini devil, drawn by hand: at this size a shrunken photo is only a blur.
// Four lines tall: any smaller and the eyes run into the mouth.
const MINI = { r: RED, d: '#a80d20', h: '#ff8a7a', k: '#2a0004', t: '#ff5a66' };
const HEAD = ['r........r', 'rrhhhhhhrr', '.rhrrrrhr.', 'rkkrrrrkkr'];
const GRIN = [...HEAD, 'rrkkrrkkrr', 'rrrrrrrrrr', 'rrkkkkkkrr', '.dddddddd.'];
const LAUGH = [...HEAD, 'rrrrrrrrrr', 'rrkkkkkkrr', 'rrkkttkkrr', '.dddddddd.'];
/** Grin, then laugh: the eyes narrow as the mouth opens. */
export const FRAMES: { rows: string[] }[] = [
  { rows: GRIN }, { rows: GRIN }, { rows: LAUGH }, { rows: GRIN },
  { rows: LAUGH }, { rows: GRIN }, { rows: LAUGH }, { rows: LAUGH },
];

const two = (n: number): string => String(n).padStart(2, '0');
export const clock = (ms: number): string => { const s = Math.max(0, Math.floor(ms / 1000)); const m = Math.floor(s / 60); return m >= 60 ? `${Math.floor(m / 60)}h ${two(m % 60)}m` : m ? `${m}m ${two(s % 60)}s` : `${s}s`; };
export const short = (n: number): string => (n < 1000 ? String(Math.round(n)) : n < 999_950 ? `${(n / 1000).toFixed(1)}k` : `${(n / 1e6).toFixed(1)}m`);

/** One glyph frame, in milliseconds. */
const TICK = 80;
/** A new phrase every this many frames, so about four seconds. */
const SAY_EVERY = 50;
/** No new tokens for this many frames (twenty seconds) and the line says so. */
const STALL_AFTER = 250;

/** Shown while Rogue is working, with the time and tokens since the user's last answer. */
export function Laughing({ label, color, work }: { label: string; color: boolean; work: { since: number; tokens: number } }) {
  const [t, setT] = useState(0);
  useEffect(() => { const id = setInterval(() => setT((x) => x + 1), TICK); return () => clearInterval(id); }, []);
  // Tokens still coming in means it is alive; the mark moves only when the count does.
  const alive = useRef({ tokens: work.tokens, at: 0 });
  useEffect(() => { if (work.tokens !== alive.current.tokens) alive.current = { tokens: work.tokens, at: t }; }, [work.tokens, t]);
  const stalled = t - alive.current.at > STALL_AFTER;

  const words = stalled ? STALLED : phrase(Math.floor(t / SAY_EVERY));
  // A bright pulse runs along the words, left to right and back.
  const pos = Math.floor(t / 2) % (words.length + 20) - 10;
  const f = FRAMES[Math.floor(t / 6) % FRAMES.length]!;
  return (
    <Box gap={2} alignItems="center" marginBottom={1}>
      {color ? <Pixels rows={f.rows} colors={MINI} /> : null}
      <Box flexDirection="column">
        <Text>
          <Text color={RED} bold>{GLYPHS[t % GLYPHS.length]} </Text>
          {[...words].map((c, i) => (i === pos ? <Text key={i} color={RED} bold>{c}</Text> : <Text key={i} dimColor={i !== pos}>{c}</Text>))}
        </Text>
        <Text>{label} <Text dimColor>({clock(Date.now() - work.since)}{work.tokens >= 1 ? ` · ↓ ${short(work.tokens)} tokens` : ''})</Text></Text>
      </Box>
    </Box>
  );
}
