/**
 * Minimal YAML frontmatter parser for skills and memory files.
 * Handles scalar values (quoted or unquoted, including globs and colons) and simple string lists.
 */

export interface ParsedFrontmatter {
  data: Record<string, string | string[]>;
  body: string;
}

function unquote(v: string): string {
  const s = v.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return s;
}

export function parseFrontmatter(raw: string): ParsedFrontmatter {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(raw);
  if (!m) return { data: {}, body: raw };
  const data: Record<string, string | string[]> = {};
  const lines = m[1]!.split(/\r?\n/);
  let listKey: string | null = null;

  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const item = /^[ \t]+-\s+(.*)$/.exec(line);
    if (item && listKey) {
      const cur = data[listKey];
      const next = unquote(item[1]!);
      if (Array.isArray(cur)) cur.push(next);
      else data[listKey] = [next];
      continue;
    }
    listKey = null;
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const [, key, rest] = kv as unknown as [string, string, string];
    const trimmed = rest.trim();
    if (!trimmed) {
      listKey = key;
      continue;
    }
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      data[key] = trimmed
        .slice(1, -1)
        .split(',')
        .map((x) => unquote(x))
        .filter(Boolean);
    } else {
      data[key] = unquote(trimmed);
    }
  }

  return { data, body: m[2]! };
}

export const asString = (v: string | string[] | undefined): string | undefined =>
  typeof v === 'string' ? v : Array.isArray(v) ? v.join(', ') : undefined;

export const asBool = (v: string | string[] | undefined, fallback = false): boolean => {
  const s = asString(v)?.toLowerCase();
  if (s === 'true' || s === 'yes' || s === '1') return true;
  if (s === 'false' || s === 'no' || s === '0') return false;
  return fallback;
};

export const asList = (v: string | string[] | undefined): string[] => {
  if (Array.isArray(v)) return v.map((x) => x.trim()).filter(Boolean);
  if (typeof v === 'string') return v.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
  return [];
};
