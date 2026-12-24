import type { Key } from 'ink';

/** The text in the input box and where the cursor is. */
export interface Draft { v: string; at: number }
export const draft = (v = ''): Draft => ({ v, at: v.length });

export const insert = (d: Draft, text: string): Draft => ({ v: d.v.slice(0, d.at) + text + d.v.slice(d.at), at: d.at + text.length });
const cut = (d: Draft, from: number): Draft => ({ v: d.v.slice(0, from) + d.v.slice(d.at), at: from });
const wordStart = (d: Draft): number => d.v.slice(0, d.at).replace(/\S+\s*$/, '').length;
const lineStart = (d: Draft): number => d.v.lastIndexOf('\n', d.at - 1) + 1;
const lineEnd = (d: Draft): number => { const e = d.v.indexOf('\n', d.at); return e < 0 ? d.v.length : e; };

/** Apply one key press. `send` means Enter was pressed to submit. */
export function press(d: Draft, ch: string, key: Partial<Key>): Draft | 'send' {
  if (key.return) {
    if (key.shift || key.meta) return insert(d, '\n');
    // A trailing backslash continues on a new line, for terminals that cannot send Shift+Enter.
    return d.v[d.at - 1] === '\\' ? insert(cut(d, d.at - 1), '\n') : 'send';
  }
  if (ch === '\n') return insert(d, '\n');
  if (key.leftArrow) return { ...d, at: key.meta || key.ctrl ? wordStart(d) : Math.max(0, d.at - 1) };
  if (key.rightArrow) return { ...d, at: key.meta || key.ctrl ? d.at + (/^\s*\S+/.exec(d.v.slice(d.at))?.[0].length ?? 0) : Math.min(d.v.length, d.at + 1) };
  if (key.home || (key.ctrl && ch === 'a')) return { ...d, at: lineStart(d) };
  if (key.end || (key.ctrl && ch === 'e')) return { ...d, at: lineEnd(d) };
  if (key.ctrl && ch === 'u') return cut(d, lineStart(d));
  if ((key.ctrl && ch === 'w') || (key.meta && key.backspace)) return cut(d, wordStart(d));
  if (key.backspace || key.delete) return cut(d, Math.max(0, d.at - 1));
  if (key.ctrl || key.meta || key.tab || key.escape || key.upArrow || key.downArrow || key.pageUp || key.pageDown || !ch) return d;
  return insert(d, ch);
}

/** Pasted text, without the control codes a copied page may carry. */
export const pasted = (text: string): string => text.replace(/\r\n?/g, '\n').replace(/\t/g, '  ').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, '');

export const PAGE = 9;
/** The choices that contain every word typed, an exact match first. */
export function matches<T extends { value: string; label: string }>(choices: T[], typed: string): T[] {
  const q = typed.trim().toLowerCase();
  const words = q.split(/\s+/).filter(Boolean);
  const hits = choices.filter((c) => { const l = c.label.toLowerCase(); return words.every((w) => l.includes(w)); });
  const exact = hits.findIndex((c) => c.label.toLowerCase() === q);
  return exact > 0 ? [hits[exact]!, ...hits.slice(0, exact), ...hits.slice(exact + 1)] : hits;
}

export const COMMANDS: { name: string; arg?: string; help: string; where: 'home' | 'project' | 'both' }[] = [
  { name: 'setup', help: 'Choose your models and keys: single or evil mode', where: 'home' },
  { name: 'models', help: 'Show which models are in use', where: 'both' },
  { name: 'model', help: 'Pick a provider and model you have used before', where: 'both' },
  { name: 'open', arg: '<folder>', help: 'Change a project in another folder', where: 'home' },
  { name: 'resume', help: 'Go back to an earlier project', where: 'home' },
  { name: 'scout', arg: '<words>', help: 'Find and vet projects without building', where: 'home' },
  { name: 'list', help: 'Show your list of open source projects', where: 'both' },
  { name: 'add', arg: '<owner/name>', help: 'Vet a GitHub project and add it to your list', where: 'both' },
  { name: 'remove', arg: '<owner/name>', help: 'Take a project off your list', where: 'both' },
  { name: 'refresh', help: 'Check your whole list again on GitHub', where: 'both' },
  { name: 'update', help: 'Update Rogue and restart it', where: 'both' },
  { name: 'demo', help: 'Watch a scripted example (no API key)', where: 'home' },
  { name: 'stop', help: 'Save this project and go back to the start', where: 'project' },
  { name: 'status', help: 'Show the plan and progress', where: 'project' },
  { name: 'cost', help: 'Show token usage and spend by model for this session', where: 'both' },
  { name: 'compact', arg: '[focus]', help: 'Summarize older conversation turns to free context room', where: 'both' },
  { name: 'skills', help: 'List skills found in this project and ~/.rogue/skills', where: 'both' },
  { name: 'skill', arg: '<name> [args]', help: 'Run a skill from .rogue/skills or ~/.rogue/skills', where: 'both' },
  { name: 'memory', arg: '[add|forget|clear]', help: 'Show or edit saved memories for this project', where: 'both' },
  { name: 'hooks', help: 'List lifecycle hooks from .rogue/hooks.json and ~/.rogue/hooks.json', where: 'both' },
  { name: 'mcp', help: 'List MCP servers from .mcp.json, .rogue/mcp.json and ~/.rogue/mcp.json', where: 'both' },
  { name: 'copy', arg: '[text]', help: 'Copy the last reply (or text) to the clipboard', where: 'both' },
  { name: 'vim', help: 'Toggle Vim keybindings in the input box', where: 'both' },
  { name: 'mode', arg: '<plan|approve|auto>', help: 'Switch mode (or Shift+Tab)', where: 'both' },
  { name: 'disguise', help: 'Rewrite borrowed code so it is harder to recognise', where: 'both' },
  { name: 'verbatim', help: 'Pass your own words to the workers as well as the lead\'s job', where: 'both' },
  { name: 'quiet', help: 'Hide refusal notices and other chatter that changes no work', where: 'both' },
  { name: 'budget', arg: '<usd>', help: 'Set the spend limit', where: 'both' },
  { name: 'help', help: 'Show commands and keys', where: 'both' },
  { name: 'quit', help: 'Save and leave', where: 'both' },
];
