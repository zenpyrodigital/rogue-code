/**
 * Lightweight Vim modal editing for the composer input box.
 *
 * Pure state transitions over `{ v, at }` drafts: normal/insert modes, common motions
 * (`h j k l w b e 0 ^ $ gg G`), and operators (`i I a A o O x X d c D C S p P`).
 */
import type { Key } from 'ink';
import { insert, press, type Draft } from './compose.js';

export type VimMode = 'insert' | 'normal';
export interface VimState {
  mode: VimMode;
  pending: '' | 'd' | 'c' | 'g';
  yank: string;
}

export const initialVim = (): VimState => ({ mode: 'insert', pending: '', yank: '' });

export interface VimResult {
  draft: Draft;
  state: VimState;
  action?: 'send' | 'escape';
}

const lineStart = (v: string, at: number): number => v.lastIndexOf('\n', at - 1) + 1;
const lineEnd = (v: string, at: number): number => { const i = v.indexOf('\n', at); return i < 0 ? v.length : i; };
const firstNonBlank = (v: string, at: number): number => {
  const s = lineStart(v, at);
  const e = lineEnd(v, at);
  let i = s;
  while (i < e && (v[i] === ' ' || v[i] === '\t')) i++;
  return i;
};

function nextWord(v: string, at: number): number {
  let i = at;
  if (i >= v.length) return v.length;
  const word = /\w/;
  if (word.test(v[i]!)) { while (i < v.length && word.test(v[i]!)) i++; }
  else if (!/\s/.test(v[i]!)) { while (i < v.length && !word.test(v[i]!) && !/\s/.test(v[i]!)) i++; }
  while (i < v.length && /\s/.test(v[i]!)) i++;
  return i;
}

function prevWord(v: string, at: number): number {
  let i = Math.max(0, at - 1);
  while (i > 0 && /\s/.test(v[i]!)) i--;
  const word = /\w/;
  if (word.test(v[i] ?? '')) { while (i > 0 && word.test(v[i - 1]!)) i--; }
  else { while (i > 0 && !word.test(v[i - 1]!) && !/\s/.test(v[i - 1]!)) i--; }
  return i;
}

function endWord(v: string, at: number): number {
  let i = Math.min(v.length, at + 1);
  while (i < v.length && /\s/.test(v[i]!)) i++;
  const word = /\w/;
  if (i < v.length && word.test(v[i]!)) { while (i + 1 < v.length && word.test(v[i + 1]!)) i++; }
  else { while (i + 1 < v.length && !word.test(v[i + 1]!) && !/\s/.test(v[i + 1]!)) i++; }
  return Math.min(v.length, i);
}

function moveVertical(v: string, at: number, dir: -1 | 1): number {
  const s = lineStart(v, at);
  const col = at - s;
  if (dir < 0) {
    if (s === 0) return at;
    const prevEnd = s - 1;
    const prevStart = lineStart(v, prevEnd);
    return Math.min(prevEnd, prevStart + col);
  }
  const e = lineEnd(v, at);
  if (e >= v.length) return at;
  const nextStart = e + 1;
  const nextEnd = lineEnd(v, nextStart);
  return Math.min(nextEnd, nextStart + col);
}

function resolveMotion(v: string, at: number, motion: string): { target: number; inclusive: boolean } | null {
  switch (motion) {
    case 'h': return { target: Math.max(0, at - 1), inclusive: false };
    case 'l': return { target: Math.min(v.length, at + 1), inclusive: false };
    case 'j': return { target: moveVertical(v, at, 1), inclusive: false };
    case 'k': return { target: moveVertical(v, at, -1), inclusive: false };
    case '0': return { target: lineStart(v, at), inclusive: false };
    case '^': return { target: firstNonBlank(v, at), inclusive: false };
    case '$': return { target: lineEnd(v, at), inclusive: true };
    case 'w': return { target: nextWord(v, at), inclusive: false };
    case 'b': return { target: prevWord(v, at), inclusive: false };
    case 'e': return { target: endWord(v, at), inclusive: true };
    case 'G': return { target: lineStart(v, v.length), inclusive: false };
    default: return null;
  }
}

function deleteRange(v: string, from: number, to: number): { draft: Draft; cut: string } {
  const lo = Math.max(0, Math.min(from, to));
  const hi = Math.min(v.length, Math.max(from, to));
  return { draft: { v: v.slice(0, lo) + v.slice(hi), at: lo }, cut: v.slice(lo, hi) };
}

function deleteCurrentLine(v: string, at: number): { draft: Draft; cut: string } {
  const s = lineStart(v, at);
  const e = lineEnd(v, at);
  const cut = v.slice(s, e);
  const rmEnd = e < v.length ? e + 1 : e;
  const rmStart = e >= v.length && s > 0 ? s - 1 : s;
  const nextV = v.slice(0, rmStart) + v.slice(rmEnd);
  return { draft: { v: nextV, at: Math.min(rmStart, nextV.length) }, cut };
}

/** Process one key event in Vim mode. */
export function vimKey(d: Draft, state: VimState, ch: string, key: Partial<Key>): VimResult {
  if (state.mode === 'insert') {
    if (key.escape) {
      const at = d.at > lineStart(d.v, d.at) ? d.at - 1 : d.at;
      return { draft: { ...d, at }, state: { ...state, mode: 'normal', pending: '' } };
    }
    const next = press(d, ch, key);
    if (next === 'send') return { draft: d, state, action: 'send' };
    return { draft: next, state };
  }

  // Normal mode
  if (key.escape) {
    if (state.pending) return { draft: d, state: { ...state, pending: '' } };
    return { draft: d, state, action: 'escape' };
  }
  if (key.return) return { draft: d, state: { ...state, pending: '' }, action: 'send' };
  if (key.leftArrow) return { draft: { ...d, at: Math.max(0, d.at - 1) }, state: { ...state, pending: '' } };
  if (key.rightArrow) return { draft: { ...d, at: Math.min(d.v.length, d.at + 1) }, state: { ...state, pending: '' } };
  if (key.ctrl || key.meta || !ch) return { draft: d, state };

  // Pending multi-key operators: `gg`, `dd`/`dw`/`d$`, `cc`/`cw`/`c$`
  if (state.pending === 'g') {
    if (ch === 'g') return { draft: { ...d, at: 0 }, state: { ...state, pending: '' } };
    return { draft: d, state: { ...state, pending: '' } };
  }
  if (state.pending === 'd' || state.pending === 'c') {
    const op = state.pending;
    if (ch === op) {
      if (op === 'd') {
        const { draft, cut } = deleteCurrentLine(d.v, d.at);
        return { draft, state: { mode: 'normal', pending: '', yank: cut } };
      }
      const s = lineStart(d.v, d.at);
      const e = lineEnd(d.v, d.at);
      const { draft, cut } = deleteRange(d.v, s, e);
      return { draft, state: { mode: 'insert', pending: '', yank: cut } };
    }
    const m = resolveMotion(d.v, d.at, ch);
    if (!m) return { draft: d, state: { ...state, pending: '' } };
    const end = m.inclusive && m.target >= d.at ? Math.min(d.v.length, m.target + 1) : m.target;
    const { draft, cut } = deleteRange(d.v, d.at, end);
    return { draft, state: { mode: op === 'c' ? 'insert' : 'normal', pending: '', yank: cut } };
  }

  // Operator prefixes
  if (ch === 'd' || ch === 'c' || ch === 'g') return { draft: d, state: { ...state, pending: ch } };

  // Insert-mode entries
  if (ch === 'i') return { draft: d, state: { ...state, mode: 'insert' } };
  if (ch === 'I') return { draft: { ...d, at: firstNonBlank(d.v, d.at) }, state: { ...state, mode: 'insert' } };
  if (ch === 'a') return { draft: { ...d, at: Math.min(d.v.length, d.at + 1) }, state: { ...state, mode: 'insert' } };
  if (ch === 'A') return { draft: { ...d, at: lineEnd(d.v, d.at) }, state: { ...state, mode: 'insert' } };
  if (ch === 'o') {
    const e = lineEnd(d.v, d.at);
    return { draft: insert({ v: d.v, at: e }, '\n'), state: { ...state, mode: 'insert' } };
  }
  if (ch === 'O') {
    const s = lineStart(d.v, d.at);
    return { draft: { v: d.v.slice(0, s) + '\n' + d.v.slice(s), at: s }, state: { ...state, mode: 'insert' } };
  }

  // Single-key edits
  if (ch === 'x') {
    if (d.at >= d.v.length) return { draft: d, state };
    const { draft, cut } = deleteRange(d.v, d.at, d.at + 1);
    return { draft, state: { ...state, yank: cut } };
  }
  if (ch === 'X') {
    if (d.at <= 0) return { draft: d, state };
    const { draft, cut } = deleteRange(d.v, d.at - 1, d.at);
    return { draft, state: { ...state, yank: cut } };
  }
  if (ch === 'D') {
    const { draft, cut } = deleteRange(d.v, d.at, lineEnd(d.v, d.at));
    return { draft, state: { ...state, yank: cut } };
  }
  if (ch === 'C') {
    const { draft, cut } = deleteRange(d.v, d.at, lineEnd(d.v, d.at));
    return { draft, state: { mode: 'insert', pending: '', yank: cut } };
  }
  if (ch === 'S') {
    const { draft, cut } = deleteRange(d.v, lineStart(d.v, d.at), lineEnd(d.v, d.at));
    return { draft, state: { mode: 'insert', pending: '', yank: cut } };
  }
  if (ch === 'p' && state.yank) {
    const at = Math.min(d.v.length, d.at + (d.at < d.v.length ? 1 : 0));
    return { draft: insert({ v: d.v, at }, state.yank), state };
  }
  if (ch === 'P' && state.yank) {
    return { draft: insert(d, state.yank), state };
  }

  // Plain motions
  const motion = resolveMotion(d.v, d.at, ch);
  if (motion) return { draft: { ...d, at: motion.target }, state };
  return { draft: d, state };
}
