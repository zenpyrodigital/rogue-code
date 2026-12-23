import { Box, Static, Text, useApp, useInput } from 'ink';
import { useEffect, useReducer, useState } from 'react';
import type { Controller, LogLine, Prompt } from './controller.js';
import type { LogKind } from './gate.js';
import { STEPS, type Mode, type State } from './types.js';

const MODE_COLOR: Record<Mode, string> = { plan: 'cyan', approve: 'yellow', auto: 'magenta' };
const MODE_HINT: Record<Mode, string> = { plan: 'proposes only, no app code', approve: 'asks before each change', auto: 'stops for licenses, cost, failures' };
const LOOK: Record<LogKind, { mark: string; color?: string; dim?: boolean }> = {
  step: { mark: '', color: 'green' }, info: { mark: '·' }, agent: { mark: '●' }, tool: { mark: '↳', dim: true },
  ok: { mark: '✓', color: 'green' }, warn: { mark: '!', color: 'yellow' }, error: { mark: '✗', color: 'red' }, doc: { mark: '' },
};

function DocLine({ line }: { line: string }) {
  const h = /^(#+) (.*)$/.exec(line);
  if (h) return <Text bold color={h[1]!.length === 1 ? 'green' : undefined}>{h[2]}</Text>;
  if (line.startsWith('+ ')) return <Text color="green">{line}</Text>;
  if (line.startsWith('- ') && !line.startsWith('- [')) return <Text>{line}</Text>;
  if (line.startsWith('! ')) return <Text color="yellow">{line}</Text>;
  return <Text>{line.replace(/\*\*/g, '') || ' '}</Text>;
}

function Line({ l }: { l: LogLine }) {
  if (l.kind === 'step') return <Box marginTop={1}><Text bold color="green">━━ {l.text.toUpperCase()} </Text></Box>;
  if (l.kind === 'doc') return <Box flexDirection="column" borderStyle="round" borderColor="gray" paddingX={1}>{l.text.trim().split('\n').map((t, i) => <DocLine key={i} line={t} />)}</Box>;
  const k = LOOK[l.kind];
  return <Box><Box width={2} flexShrink={0}><Text color={k.color}>{k.mark}</Text></Box><Text color={k.color} dimColor={k.dim}>{l.text}</Text></Box>;
}

/** One-line text entry that keeps pasted text and allows moving the cursor. */
function Entry({ initial, onSubmit }: { initial: string; onSubmit(v: string): void }) {
  const [{ v, at }, set] = useState({ v: initial, at: initial.length });
  useInput((ch, key) => {
    if (key.return) return onSubmit(v.trim());
    if (key.leftArrow) return set({ v, at: Math.max(0, at - 1) });
    if (key.rightArrow) return set({ v, at: Math.min(v.length, at + 1) });
    if (key.backspace || key.delete) return set((s) => ({ v: s.v.slice(0, Math.max(0, s.at - 1)) + s.v.slice(s.at), at: Math.max(0, s.at - 1) }));
    if (key.ctrl || key.meta || key.tab || key.escape || key.upArrow || key.downArrow || !ch) return;
    const t = ch.replace(/[\r\n]+/g, ' ');
    set((s) => ({ v: s.v.slice(0, s.at) + t + s.v.slice(s.at), at: s.at + t.length }));
  });
  return <Text><Text color="green">› </Text>{v.slice(0, at)}<Text inverse>{v[at] ?? ' '}</Text>{v.slice(at + 1)}</Text>;
}

function Menu({ items, onPick }: { items: { label: string; hint?: string }[]; onPick(i: number): void }) {
  const [at, setAt] = useState(0);
  useInput((ch, key) => {
    if (key.upArrow) setAt((a) => (a + items.length - 1) % items.length);
    else if (key.downArrow) setAt((a) => (a + 1) % items.length);
    else if (key.return) onPick(at);
    else if (/^[1-9]$/.test(ch) && Number(ch) <= items.length) onPick(Number(ch) - 1);
  });
  return <Box flexDirection="column">{items.map((c, i) => (
    <Text key={i} color={i === at ? 'green' : undefined}>{i === at ? '❯' : ' '} {i + 1}. {c.label}{c.hint ? <Text dimColor>  {c.hint}</Text> : null}</Text>))}</Box>;
}

function PromptBox({ p, color }: { p: Prompt; color: string }) {
  const [typing, setTyping] = useState(p.type === 'ask' && p.options.length === 0);
  return (
    <Box flexDirection="column" borderStyle="round" borderColor={color} paddingX={1}>
      <Text bold>{p.title}</Text>
      {p.type === 'choose' && p.body ? <Box flexDirection="column" marginY={1}>{p.body.split('\n').map((t, i) => <Text key={i} color={/^\+/.test(t) ? 'green' : /^-/.test(t) ? 'red' : /^Check:/.test(t) ? 'yellow' : undefined}>{t || ' '}</Text>)}</Box> : null}
      {p.type === 'choose' ? <Menu items={p.choices} onPick={(i) => p.done(p.choices[i]!.value)} />
        : typing ? <Entry initial={p.initial} onSubmit={p.done} />
          : <Menu items={[...p.options.map((label) => ({ label })), { label: 'Type my own answer' }]} onPick={(i) => (i < p.options.length ? p.done(p.options[i]!) : setTyping(true))} />}
    </Box>
  );
}

function Rail({ s }: { s: State }) {
  const now = s.step === 'done' ? STEPS.length : STEPS.indexOf(s.step);
  const built = s.tasks.filter((t) => t.status !== 'todo').length;
  return <Text>{STEPS.map((x, i) => (
    <Text key={x} color={i <= now ? 'green' : undefined} bold={i === now} dimColor={i > now}>
      {i < now ? '✓' : i === now ? '●' : '○'} {x}{x === 'build' && s.tasks.length ? ` ${built}/${s.tasks.length}` : ''}{i < STEPS.length - 1 ? '  ' : ''}
    </Text>))}</Text>;
}

const FRAMES = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏';
function Busy({ label }: { label: string }) {
  const [t, setT] = useState(0);
  useEffect(() => { const id = setInterval(() => setT((x) => x + 1), 100); return () => clearInterval(id); }, []);
  useEffect(() => setT(0), [label]);
  return <Text><Text color="green">{FRAMES[t % FRAMES.length]}</Text> {label} <Text dimColor>{Math.floor(t / 10)}s</Text></Text>;
}

export function App({ c, onQuit }: { c: Controller; onQuit(): void }) {
  const [, redraw] = useReducer((x: number) => x + 1, 0);
  useEffect(() => c.subscribe(redraw), [c]);
  const { suspendTerminal } = useApp();
  useEffect(() => { c.suspend = (fn) => suspendTerminal(fn); }, [c, suspendTerminal]);
  useInput((ch, key) => {
    if (key.tab && key.shift) c.cycleMode();
    if (key.ctrl && ch === 'c') onQuit();
  });
  const mode = c.mode();
  const p = c.prompts[0];
  return (
    <>
      <Static items={c.lines}>{(l) => <Line key={l.id} l={l} />}</Static>
      <Box flexDirection="column" marginTop={1}>
        {p ? <PromptBox key={p.id} p={p} color={MODE_COLOR[mode]} /> : c.working ? <Busy label={c.working} /> : null}
        {c.state ? <Rail s={c.state} /> : null}
        <Text><Text color={MODE_COLOR[mode]} bold>{mode.toUpperCase()}</Text><Text dimColor> {MODE_HINT[mode]} | Shift+Tab to switch{c.state ? ` | $${c.state.spentUsd.toFixed(2)} of $${c.state.budgetUsd.toFixed(2)}` : ''} | Ctrl+C to quit</Text></Text>
      </Box>
    </>
  );
}
