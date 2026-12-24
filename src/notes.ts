import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { memoryPrompt } from './memory.js';
import { loadSkills, skillsIndex } from './skills.js';
import { readPlain } from './store.js';
import type { State } from './types.js';

/** Files with instructions, skills, hooks or MCP config for AI tools. Never copied from borrowed repos. */
const FILES = ['rogue.md', 'agents.md', 'claude.md'];
const AI_CONFIG = /(^|\/)(\.(rogue|claude|agents)\/(skills|hooks\.json|mcp\.json)|\.mcp\.json)(\/|$)/i;
export const isNotes = (path: string): boolean =>
  FILES.includes(path.slice(path.lastIndexOf('/') + 1).toLowerCase()) || AI_CONFIG.test(path.replace(/\\/g, '/'));

const names = (root: string): string[] => { try { return readdirSync(root); } catch { return []; } };
export const hasNotes = (root: string): boolean => names(root).some((f) => f.toLowerCase() === 'rogue.md');

/** The project's own instructions as they are now, worded for the model. Empty when there are none. Links are not followed. */
export function projectNotes(root: string, home?: string): string {
  const all = names(root);
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const want of FILES) {
    const name = all.find((f) => f.toLowerCase() === want);
    const text = name && readPlain(join(root, name))?.toString('utf8').trim();
    // Many projects keep the same text in two of these.
    if (!text || seen.has(text)) continue;
    seen.add(text);
    parts.push(`--- ${name}\n${text.slice(0, 12_000)}`);
  }
  const notes = parts.length ? `\n\nThe user keeps these notes and rules for this project. Follow them. Where they disagree, the first file wins. Parts about tools you do not have do not apply.\n${parts.join('\n\n')}` : '';
  const mem = memoryPrompt(root, home);
  const skills = skillsIndex(loadSkills(root, home));
  return notes + mem + skills;
}

/** The first ROGUE.md. After this it belongs to the user, and Rogue only reads it. */
export function firstNotes(s: State): string {
  const about = s.existing?.about;
  const bp = s.blueprint!;
  const row = (what: string, cmd: string | undefined): string[] => (cmd ? [`- ${what}: \`${cmd}\``] : []);
  const tests = about ? about.test : bp.tasks.at(-1)?.test;
  return [
    `# ${about?.name ?? s.brief!.name}`, '',
    'Rogue Code reads this file before every step. Edit it freely: Rogue never changes it.', '',
    '## What this is', '', about?.summary ?? s.brief!.summary, '',
    '## Commands', '', ...row('Install', about?.install), ...row('Test', tests), ...row('Start', about?.start ?? bp.start), `- Runs in: ${bp.image}`, '',
    '## How it is built', '', about?.conventions || bp.architecture, '',
    ...(about?.limits.length ? ['## Cannot be tested in a container', '', ...about.limits.map((l) => `- ${l}`), ''] : []),
    '## Rules', '', '- Add your own here, for example: ask before adding a dependency', '',
  ].join('\n');
}
