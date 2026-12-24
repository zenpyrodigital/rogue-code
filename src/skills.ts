/**
 * Markdown skill discovery, frontmatter parsing, and argument substitution.
 *
 * Looks in project skill folders (`.rogue/skills`, `.claude/skills`, `.agents/skills`)
 * and user skills (`~/.rogue/skills`), deduplicating symlinks by realpath.
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { asBool, asList, asString, parseFrontmatter } from './frontmatter.js';

export interface Skill {
  name: string;
  description: string;
  whenToUse?: string;
  argumentHint?: string;
  argumentNames: string[];
  userInvocable: boolean;
  disableModelInvocation: boolean;
  paths?: string[];
  source: 'project' | 'user';
  filePath: string;
  baseDir: string;
  body: string;
}

/** Parse a command-line style argument string, preserving quoted phrases. */
export function parseArguments(raw: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]!;
    if (c === '\\' && quote !== "'" && i + 1 < raw.length) { cur += raw[++i]; continue; }
    if (quote) {
      if (c === quote) quote = '';
      else cur += c;
      continue;
    }
    if (c === '"' || c === "'") { quote = c; continue; }
    if (/\s/.test(c)) { if (cur) { out.push(cur); cur = ''; } continue; }
    cur += c;
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * Substitute `$ARGUMENTS`, `$ARGUMENTS[n]`, `$n`, and named `$arg` placeholders.
 * Appends `ARGUMENTS: <args>` if args were supplied and no placeholder matched.
 */
export function substituteArguments(
  content: string,
  args?: string,
  argumentNames: string[] = [],
  appendIfNoPlaceholder = true,
): string {
  if (args === undefined) return content;
  const parsed = parseArguments(args);
  let out = content;

  for (let i = 0; i < argumentNames.length; i++) {
    const name = argumentNames[i];
    if (!name || /^\d+$/.test(name)) continue;
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(`\\$${escaped}(?![\\[\\w])`, 'g'), parsed[i] ?? '');
  }

  out = out.replace(/\$ARGUMENTS\[(\d+)\]/g, (_, n: string) => parsed[Number(n)] ?? '');
  out = out.replace(/\$(\d+)(?!\w)/g, (_, n: string) => parsed[Number(n)] ?? '');
  out = out.replaceAll('$ARGUMENTS', args);

  if (out === content && appendIfNoPlaceholder && args.trim()) {
    out = `${out}\n\nARGUMENTS: ${args}`;
  }
  return out;
}

function firstLineDescription(body: string, fallback: string): string {
  for (const line of body.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    return t.slice(0, 140);
  }
  return fallback;
}

function readSkillFile(filePath: string, fallbackName: string, source: 'project' | 'user'): Skill | null {
  let raw: string;
  try { raw = readFileSync(filePath, 'utf8'); } catch { return null; }
  const { data, body } = parseFrontmatter(raw);
  const name = (asString(data.name) ?? fallbackName).trim().toLowerCase();
  if (!name) return null;
  const description = asString(data.description) ?? firstLineDescription(body, `Skill ${name}`);
  const argumentNames = asList(data.arguments).filter((n) => !/^\d+$/.test(n));
  const rawPaths = asList(data.paths).map((p) => (p.endsWith('/**') ? p.slice(0, -3) : p)).filter(Boolean);
  const paths = rawPaths.length && !rawPaths.every((p) => p === '**') ? rawPaths : undefined;
  return {
    name,
    description,
    whenToUse: asString(data.when_to_use),
    argumentHint: asString(data['argument-hint']),
    argumentNames,
    userInvocable: asBool(data['user-invocable'], true),
    disableModelInvocation: asBool(data['disable-model-invocation'], false),
    paths,
    source,
    filePath,
    baseDir: dirname(filePath),
    body: body.trim(),
  };
}

function scanDir(dir: string, source: 'project' | 'user', seenPaths: Set<string>, byName: Map<string, Skill>): void {
  if (!existsSync(dir)) return;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    let filePath: string | null = null;
    let fallbackName = '';
    const full = join(dir, entry.name);
    if (entry.isDirectory() || entry.isSymbolicLink()) {
      const nested = join(full, 'SKILL.md');
      if (existsSync(nested)) { filePath = nested; fallbackName = entry.name; }
    }
    if (!filePath && (entry.isFile() || entry.isSymbolicLink()) && entry.name.toLowerCase().endsWith('.md')) {
      filePath = full;
      fallbackName = basename(entry.name, '.md');
    }
    if (!filePath) continue;
    let real: string;
    try { real = realpathSync(filePath); } catch { continue; }
    if (seenPaths.has(real)) continue;
    seenPaths.add(real);
    const skill = readSkillFile(real, fallbackName, source);
    if (skill && !byName.has(skill.name)) byName.set(skill.name, skill);
  }
}

/** Discover skills from project folders (highest priority) and `~/.rogue/skills`. */
export function loadSkills(projectRoot?: string, home = join(homedir(), '.rogue')): Skill[] {
  const seenPaths = new Set<string>();
  const byName = new Map<string, Skill>();
  if (projectRoot) {
    scanDir(join(projectRoot, '.rogue', 'skills'), 'project', seenPaths, byName);
    scanDir(join(projectRoot, '.claude', 'skills'), 'project', seenPaths, byName);
    scanDir(join(projectRoot, '.agents', 'skills'), 'project', seenPaths, byName);
  }
  scanDir(join(home, 'skills'), 'user', seenPaths, byName);
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export function findSkill(skills: readonly Skill[], name: string): Skill | undefined {
  const want = name.trim().toLowerCase();
  return skills.find((s) => s.name === want);
}

/** Expand a skill's markdown body with arguments, ready to pass into a prompt. */
export function renderSkill(skill: Skill, args?: string): string {
  const expanded = substituteArguments(skill.body, args, skill.argumentNames);
  return `Skill "${skill.name}" (from ${skill.baseDir}):\n\n${expanded}`;
}

/** Compact one-line-per-skill index for system/project prompts (full body loads only when invoked). */
export function skillsIndex(skills: readonly Skill[]): string {
  const available = skills.filter((s) => !s.disableModelInvocation);
  if (available.length === 0) return '';
  const rows = available.map((s) => `- /${s.name}${s.argumentHint ? ` ${s.argumentHint}` : ''}: ${s.description}`);
  return `\n\nAvailable skills (the user can run any of these with /skill <name> or /<name>):\n${rows.join('\n')}`;
}
