import { Box, Text } from 'ink';
import { readFileSync } from 'node:fs';
import { useEffect, useState } from 'react';
import { LOGO, LOGO_COLORS } from './logo-data.js';

export const VERSION = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;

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
        <Text><Text color={RED}>v{VERSION}</Text><Text dimColor>  Borrow boldly. Credit everyone.</Text></Text>
      </Box>
    </Box>
  );
}

// The mini devil, drawn by hand: at this size a shrunken photo is only a blur.
const MINI = { r: '#e5162d', d: '#a80d20', h: '#ff8a7a', k: '#2a0004', t: '#ff5a66' };
const HEAD = ['r............r', 'rr..hhhhhh..rr', '.rrhhhhhhhhrr.', '.rhhrrrrrrhhr.', 'rrrrrrrrrrrrrr'];
const GRIN = [...HEAD, 'rrkkrrrrrrkkrr', 'rrrkkrrrrkkrrr', 'rrrrrrrrrrrrrr', 'rrkkkkkkkkkkrr', '.drkkkkkkkkrd.', '..dddddddddd..'];
const LAUGH = [...HEAD, 'rrkkrrrrrrkkrr', 'rrrrrrrrrrrrrr', 'rrkkkkkkkkkkrr', 'rrkkkkkkkkkkrr', '.drkkttttkkrd.', '..dddddddddd..'];
const BLANK = '.'.repeat(14);
/** Grin, then three ha's: the head bounces up as the mouth opens. */
export const FRAMES: { rows: string[]; ha: string }[] = [
  { rows: [BLANK, ...GRIN], ha: '' }, { rows: [BLANK, ...GRIN], ha: '' },
  { rows: [...LAUGH, BLANK], ha: 'ha' }, { rows: [BLANK, ...GRIN], ha: 'ha' },
  { rows: [...LAUGH, BLANK], ha: 'ha ha' }, { rows: [BLANK, ...GRIN], ha: 'ha ha' },
  { rows: [...LAUGH, BLANK], ha: 'ha ha ha' }, { rows: [BLANK, ...LAUGH], ha: 'ha ha ha' },
];

const two = (n: number): string => String(n).padStart(2, '0');
export const clock = (ms: number): string => { const s = Math.max(0, Math.floor(ms / 1000)); const m = Math.floor(s / 60); return m >= 60 ? `${Math.floor(m / 60)}h ${two(m % 60)}m` : m ? `${m}m ${two(s % 60)}s` : `${s}s`; };
export const short = (n: number): string => (n < 1000 ? String(Math.round(n)) : n < 999_950 ? `${(n / 1000).toFixed(1)}k` : `${(n / 1e6).toFixed(1)}m`);

/** Shown while Rogue is working, with the time and tokens since the user's last answer. */
export function Laughing({ label, color, work }: { label: string; color: boolean; work: { since: number; tokens: number } }) {
  const [t, setT] = useState(0);
  useEffect(() => { const id = setInterval(() => setT((x) => x + 1), 160); return () => clearInterval(id); }, []);
  const f = FRAMES[t % FRAMES.length]!;
  return (
    <Box gap={2} alignItems="center" marginBottom={1}>
      {color ? <Pixels rows={f.rows} colors={MINI} /> : null}
      <Box flexDirection="column">
        <Text color={RED} bold>{f.ha || ' '}</Text>
        <Text>{label} <Text dimColor>({clock(Date.now() - work.since)}{work.tokens >= 1 ? ` · ↓ ${short(work.tokens)} tokens` : ''})</Text></Text>
      </Box>
    </Box>
  );
}
