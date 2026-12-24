import { Box, Static, Text, useApp, useInput, usePaste, useWindowSize } from 'ink';
import type { OnResized } from './resize.js';
import { useEffect, useReducer, useRef, useState } from 'react';
import { COMMANDS, draft, insert, matches, PAGE, pasted, press, type Draft } from './compose.js';
import { searchHistory } from './history.js';
import { Banner, Laughing } from './logo.js';
import { applyAtSuggestion, findAtToken, suggestFiles } from './suggest.js';
import type { Controller, LogLine, Prompt } from './controller.js';
import type { LogKind } from './gate.js';
import { STEPS, type Mode, type State } from './types.js';
import { initialVim, vimKey, type VimState } from './vim.js';

const MODE_COLOR: Record<Mode, string> = { plan: 'cyan', approve: 'yellow', auto: 'magenta' };
const MODE_HINT: Record<Mode, string> = { plan: 'proposes only, no app code', approve: 'asks before each change', auto: 'stops for cost, failures' };
const LOOK: Record<LogKind, { mark: string; color?: string; dim?: boolean }> = {
  you: { mark: '›', color: 'cyan' }, step: { mark: '', color: 'green' }, info: { mark: '·' }, agent: { mark: '●' }, tool: { mark: '↳', dim: true },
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
  return <Box paddingRight={2}><Box width={2} flexShrink={0}><Text color={k.color}>{k.mark}</Text></Box><Text color={k.color} dimColor={k.dim}>{l.text}</Text></Box>;
}

/** One page of a long list. */
function SearchBox({ p, at, typed }: { p: Prompt; at: number; typed: string }) {
  const hits = matches(p.choices, typed);
  const page = Math.floor(at / PAGE);
  const pages = Math.ceil(hits.length / PAGE);
  return (
    <Box flexDirection="column" marginBottom={1} paddingX={1}>
      <Text bold>{p.title}</Text>
      {hits.slice(page * PAGE, (page + 1) * PAGE).map((c, i) => { const on = page * PAGE + i === at; return <Text key={c.value} color={on ? 'green' : undefined}>{on ? '❯' : ' '} {c.label}{c.hint ? <Text dimColor>  {c.hint}</Text> : null}</Text>; })}
      <Text dimColor>{hits.length === 0 ? 'Nothing matches. Enter uses the name as you typed it.' : `${pages > 1 ? `Page ${page + 1} of ${pages}, ← → to switch | ` : ''}${typed.trim() ? `${hits.length} of ${p.choices.length} match` : `${hits.length} in all`} | type to search`}</Text>
    </Box>
  );
}

function PromptBox({ p, at, dim }: { p: Prompt; at: number; dim: boolean }) {
  return (
    <Box flexDirection="column" marginBottom={1} paddingX={1}>
      <Text bold>{p.title}</Text>
      {p.body ? <Box flexDirection="column" marginY={1}>{p.body.split('\n').map((t, i) => <Text key={i} color={/^\+/.test(t) ? 'green' : /^-/.test(t) ? 'red' : /^Check:/.test(t) ? 'yellow' : undefined}>{t || ' '}</Text>)}</Box> : null}
      {p.choices.map((c, i) => (
        <Text key={i} color={i === at && !dim ? 'green' : undefined} dimColor={dim}>{i === at && !dim ? '❯' : ' '} {i + 1}. {c.label}{c.hint ? <Text dimColor>  {c.hint}</Text> : null}</Text>))}
    </Box>
  );
}

/** The box at the bottom. It is always there, so what you are typing survives whatever happens above it. */
function Composer({ c, color, rows = 24 }: { c: Controller; color: string; rows?: number }) {
  const p = c.prompts[0];
  const [d, setDraft] = useState<Draft>(draft());
  const [at, setAt] = useState(0);
  const [back, setBack] = useState(0);
  const [rev, setRev] = useState<{ query: string; skip: number; saved: Draft } | null>(null);
  const [vim, setVim] = useState<VimState>(initialVim);
  const vimRef = useRef(vim);
  const setVimState = (s: VimState): void => { vimRef.current = s; setVim(s); };
  // Keys can arrive faster than redraws, so handlers read the newest draft from here.
  const now = useRef(d);
  const row = useRef(0);
  const go = (n: number): void => { row.current = n; setAt(n); };
  const set = (x: Draft): void => {
    if (x.v !== now.current.v) {
      if (p?.search) go(0);
      setCmd(0);
      setFileAt(0);
    }
    now.current = x;
    setDraft(x);
  };
  useEffect(() => { go(0); setBack(0); setRev(null); setVimState(initialVim()); if (p?.initial) set(draft(p.initial)); }, [p?.id]);

  const revHit = rev ? searchHistory(c.history, rev.query, rev.skip) : null;

  const here = c.state ? 'project' : 'home';
  const typed = /^\/([a-z0-9_-]*)$/i.exec(d.v);
  const builtIn = COMMANDS.filter((x) => x.where === 'both' || x.where === here);
  const allCmds = [
    ...builtIn,
    ...c.skillCommands.filter((s) => !builtIn.some((b) => b.name === s.name)),
  ];
  const found = typed && !p?.secret ? allCmds.filter((x) => x.name.toLowerCase().startsWith(typed[1]!.toLowerCase())) : [];
  const [cmd, setCmd] = useState(0);
  const cmdIdx = found.length ? Math.min(cmd, found.length - 1) : 0;
  const chosen = found[cmdIdx];
  const maxMenu = Math.max(4, Math.min(7, Math.floor((rows - 10) / 2)));
  const winStart = Math.max(0, Math.min(cmdIdx - Math.floor(maxMenu / 2), found.length - maxMenu));
  const visibleFound = found.slice(winStart, winStart + maxMenu);

  const atTok = !rev && !p?.secret && !found.length && c.projectRoot ? findAtToken(d) : null;
  const fileHits = atTok && c.projectRoot ? suggestFiles(c.projectRoot, atTok.query, Math.min(6, maxMenu)) : [];
  const [fileAt, setFileAt] = useState(0);
  const chosenFile = fileHits[Math.min(fileAt, Math.max(0, fileHits.length - 1))];
  const send = (v: string): void => { set(draft()); setBack(0); setCmd(0); setFileAt(0); c.submit(v); };

  useInput((ch, key) => {
    if (key.eventType === 'release') return;
    const cur = now.current;
    // Ctrl+R: reverse incremental search through saved prompt history.
    if (key.ctrl && ch === 'r' && !p?.secret) {
      if (!rev) setRev({ query: '', skip: 0, saved: cur });
      else setRev({ ...rev, skip: rev.skip + 1 });
      return;
    }
    if (rev) {
      if (key.escape || (key.ctrl && ch === 'g')) { set(rev.saved); setRev(null); return; }
      const hit = searchHistory(c.history, rev.query, rev.skip);
      if (key.tab || key.rightArrow) { set(hit ? draft(hit.match) : rev.saved); setRev(null); return; }
      if (key.return) { setRev(null); if (hit) return send(hit.match); set(rev.saved); return; }
      if (key.backspace || key.delete) { setRev({ ...rev, query: rev.query.slice(0, -1), skip: 0 }); return; }
      if (!key.ctrl && !key.meta && ch && !key.upArrow && !key.downArrow && !key.leftArrow) {
        const cleanCh = pasted(ch.replace(/\r$/, ''));
        setRev({ ...rev, query: rev.query + cleanCh, skip: 0 });
      }
      return;
    }
    // Fast typing or dictation can deliver text and Enter together, as one piece.
    if (ch.length > 1 && !key.ctrl && !key.meta) {
      const whole = insert(now.current, pasted(ch.replace(/\r$/, '')));
      return ch.endsWith('\r') && whole.v.trim() ? send(whole.v) : set(whole);
    }
    if (c.vim() && !p?.secret && !p?.search) {
      if (key.tab) {
        if (!key.shift && chosen) { set(draft(`/${chosen.name} `)); return; }
        if (!key.shift && atTok && chosenFile) { set(applyAtSuggestion(cur, atTok, chosenFile)); setFileAt(0); return; }
        return;
      }
      const res = vimKey(cur, vimRef.current, ch, key);
      setVimState(res.state);
      if (res.action === 'escape') {
        if (c.escape) return c.escape();
        if (c.working || !p) c.interrupt?.();
        return;
      }
      if (res.action === 'send') {
        if (chosen) return chosen.arg && !chosen.arg.startsWith('[') ? set(draft(`/${chosen.name} `)) : send(`/${chosen.name}`);
        if (atTok && chosenFile) { set(applyAtSuggestion(cur, atTok, chosenFile)); setFileAt(0); return; }
        if (res.draft.v.trim()) return send(res.draft.v);
        if (p?.choices.length) p.done({ value: p.choices[row.current]!.value });
        return;
      }
      return set(res.draft);
    }
    if (key.escape) { if (cur.v) { set(draft()); return; } if (c.escape) return c.escape(); if (c.working) return c.interrupt?.(); if (!p) c.interrupt?.(); return; }
    if (key.tab) {
      if (!key.shift && chosen) { set(draft(`/${chosen.name} `)); return; }
      if (!key.shift && atTok && chosenFile) { set(applyAtSuggestion(cur, atTok, chosenFile)); setFileAt(0); return; }
      return;
    }
    if (p?.search && !found.length) {
      const hits = matches(p.choices, cur.v);
      const [n, last] = [row.current, hits.length - 1];
      if (key.upArrow || key.downArrow) return hits.length ? go((n + (key.upArrow ? last : 1)) % hits.length) : undefined;
      if (key.leftArrow || key.pageUp) return go(Math.max(0, (Math.floor(n / PAGE) - 1) * PAGE));
      if (key.rightArrow || key.pageDown) { const to = (Math.floor(n / PAGE) + 1) * PAGE; return to <= last ? go(to) : undefined; }
      if (key.return && !cur.v.startsWith('/') && hits[n]) { const { value } = hits[n]; set(draft()); return p.done({ value }); }
    }
    if (key.upArrow || key.downArrow) {
      const step = key.upArrow ? -1 : 1;
      if (found.length) return setCmd((x) => (Math.min(x, found.length - 1) + step + found.length) % found.length);
      if (fileHits.length) return setFileAt((x) => (Math.min(x, fileHits.length - 1) + step + fileHits.length) % fileHits.length);
      if (p?.choices.length && !cur.v) return go((row.current + step + p.choices.length) % p.choices.length);
      const n = Math.min(c.history.length, Math.max(0, back - step));
      if (p?.secret || n === back) return;
      setBack(n);
      return set(draft(n ? c.history[c.history.length - n]! : ''));
    }
    const next = press(cur, ch, key);
    if (next !== 'send') return set(next);
    if (chosen) return chosen.arg && !chosen.arg.startsWith('[') ? set(draft(`/${chosen.name} `)) : send(`/${chosen.name}`);
    if (atTok && chosenFile) { set(applyAtSuggestion(cur, atTok, chosenFile)); setFileAt(0); return; }
    if (cur.v.trim()) return send(cur.v);
    if (p?.choices.length) p.done({ value: p.choices[row.current]!.value });
  });
  usePaste((t) => set(insert(now.current, pasted(t))));

  const shown = p?.secret ? '•'.repeat(d.v.length) : d.v;
  const under = shown[d.at];
  const hint = p ? p.hint ?? 'choose with ↑ ↓ and Enter' : c.interrupt ? 'type to steer, Esc to interrupt' : 'type to steer';
  return (
    <>
      {p?.search ? <SearchBox p={p} at={at} typed={d.v} /> : p?.title ? <PromptBox p={p} at={at} dim={d.v !== ''} /> : null}
      <Box borderStyle="single" borderLeft={false} borderRight={false} borderColor={color} paddingX={1}>
        {c.vim() ? <Text color={vim.mode === 'normal' ? 'yellow' : 'cyan'} bold>{vim.mode === 'normal' ? 'NOR ' : 'INS '}</Text> : null}
        <Text color={color}>› </Text>
        {shown ? <Text>{shown.slice(0, d.at)}<Text inverse>{under === undefined || under === '\n' ? ' ' : under}</Text>{under === '\n' ? '\n' : ''}{shown.slice(d.at + 1)}</Text>
          : <Text><Text inverse> </Text><Text dimColor>{hint}</Text></Text>}
      </Box>
      {rev ? (
        <Text dimColor>
          (history search{revHit ? ` ${((rev.skip % revHit.total) + 1)}/${revHit.total}` : ' — no match'}) `{rev.query}`: {revHit ? <Text color="green">{revHit.match.replace(/\n/g, ' ↵ ').slice(0, 80)}</Text> : '—'} | Ctrl+R older, Tab edit, Enter send, Esc cancel
        </Text>
      ) : null}
      {!rev && visibleFound.length ? (
        <Box flexDirection="column">
          {visibleFound.map((x) => (
            <Text key={x.name} wrap="truncate-end" color={x === chosen ? 'green' : undefined}>
              {x === chosen ? '❯' : ' '} /{x.name}{x.arg ? ` ${x.arg}` : ''}<Text dimColor>  {x.help}</Text>
            </Text>
          ))}
          {found.length > visibleFound.length ? (
            <Text dimColor>  ↑ ↓ scroll ({cmdIdx + 1}/{found.length}) · type to filter</Text>
          ) : null}
        </Box>
      ) : null}
      {!rev && !found.length && fileHits.length ? fileHits.map((f) => <Text key={f} wrap="truncate-end" color={f === chosenFile ? 'green' : undefined}>{f === chosenFile ? '❯' : ' '} @{f}</Text>) : null}
    </>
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

const BANNER: LogLine = { id: -1, kind: 'doc', text: '' };

export function App({ c, onQuit, onResized, columns = 80, color = true }: { c: Controller; onQuit(): void; onResized?: OnResized; columns?: number; color?: boolean }) {
  const [, redraw] = useReducer((x: number) => x + 1, 0);
  useEffect(() => c.subscribe(redraw), [c]);
  // A new key makes Static print everything again, which it otherwise does only once per line.
  const [drawn, again] = useReducer((x: number) => x + 1, 0);
  useEffect(() => onResized?.(again), [onResized]);
  const { suspendTerminal } = useApp();
  const size = useWindowSize();
  useEffect(() => { c.suspend = (fn) => suspendTerminal(fn); }, [c, suspendTerminal]);
  useInput((ch, key) => {
    if (key.tab && key.shift) c.cycleMode();
    if (key.ctrl && ch === 'c') onQuit();
  });
  const mode = c.mode();
  const p = c.prompts[0];
  return (
    <>
      <Static key={drawn} items={[BANNER, ...c.lines]}>{(l) => (l === BANNER ? <Banner key={l.id} columns={drawn ? size.columns : columns} color={color} /> : <Line key={l.id} l={l} />)}</Static>
      <Box flexDirection="column" marginTop={1}>
        {!p && c.working ? <Laughing key={c.working} label={c.working} color={color} work={c.work} /> : null}
        <Composer c={c} color={MODE_COLOR[mode]} rows={size.rows} />
        {c.state ? <Rail s={c.state} /> : null}
        <Text><Text color={MODE_COLOR[mode]} bold>{mode.toUpperCase()}</Text><Text dimColor> {MODE_HINT[mode]} | Shift+Tab to switch | / for commands{c.state ? ` | $${c.state.spentUsd.toFixed(2)} of $${c.state.budgetUsd.toFixed(2)}` : ''} | Ctrl+C to quit{c.brain ? ` | ${c.brain}` : ''}</Text></Text>
      </Box>
    </>
  );
}
