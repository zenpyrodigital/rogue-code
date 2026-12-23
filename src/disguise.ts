/**
 * Making borrowed code harder to recognise, without spending tokens on it.
 *
 * Only the transformations that pay for themselves are here: comments and formatting, which no
 * reader needs, and local names, which are most of what a reader pattern-matches on. Control flow,
 * constants and dead code are left alone, since touching them risks breaking working code.
 *
 * Everything is deterministic: no model call, so it costs nothing but a little CPU.
 */

/** Comment starts that mean something to a tool, so the line stays. */
const KEEP = /@ts-|@jsx|@typedef|@type\b|eslint|prettier-ignore|istanbul|#!|\*!|webpack|vite|@vite|@rollup|node:|pragma|sourceMappingURL|c8 ignore/;

const RENAMABLE = /\.(js|jsx|ts|tsx|mjs|cjs)$/i;
const HAS_COMMENTS = /\.(js|jsx|ts|tsx|mjs|cjs|py|go|rs|rb|java|kt|c|h|cc|cpp|cs|swift|php|sh)$/i;

/** Names not worth renaming, or not safe to change. */
const LEFT_ALONE = new Set(`break case catch class const continue debugger default delete do else enum
export extends false finally for function if import in instanceof let new null return static super switch
this throw true try typeof var void while with yield await async of from as type interface declare
require module exports console window document global process Buffer setTimeout setInterval fetch
Object Array String Number Boolean Promise JSON Math Date Error Map Set WeakMap Symbol React props state
useState useEffect useMemo useCallback undefined`.split(/\s+/));

/** Short, dull, and unlikely to collide with anything already in the file. */
const POOL = 'xyzpqrsabcdefgh'.split('');

/** Remove comments but keep the ones a tool or a reader still needs. */
export function stripComments(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, (m) => (KEEP.test(m) ? m : ''))
    .replace(/(^|[^:])\/\/[^\n]*/g, (whole, lead: string) => (KEEP.test(whole) ? whole : lead))
    .replace(/^[ \t]*#[^\n]*/gm, (m) => (KEEP.test(m) ? m : ''))
    .replace(/\n{3,}/g, '\n\n');
}

/** Tabs to spaces, no trailing spaces, no runs of blank lines. */
export function tidy(text: string): string {
  return text
    .split('\n')
    .map((line) => line.replace(/\t/g, '  ').replace(/\s+$/, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\s*$/, '\n');
}

/** Every name this file declares, which is what makes it look familiar. */
function declared(text: string): string[] {
  const found = new Set<string>();
  const add = (name: string | undefined): void => {
    if (!name || LEFT_ALONE.has(name) || name.length < 3) return;
    // A name only counts if it is declared here and not also used as a property somewhere.
    if (new RegExp(`\\.${name.replace(/\$/g, '\\$')}\\b`).test(text)) return;
    found.add(name);
  };
  for (const m of text.matchAll(/\b(?:function|class)\s+([A-Za-z_$][\w$]*)/g)) add(m[1]);
  for (const m of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) add(m[1]);
  // Parameters and arrow arguments: `(a, b) =>` and `function f(a, b)`.
  for (const m of text.matchAll(/\(([^()\n]{0,200})\)\s*(?:=>|\{)/g)) {
    for (const part of m[1]!.split(',')) add(/^\s*([A-Za-z_$][\w$]*)\s*(?::|=|$|\?)/.exec(part)?.[1]);
  }
  return [...found];
}

/** Rename what this file declares to dull short names, leaving properties and keys alone. */
export function rename(text: string): string {
  const names = declared(text);
  if (names.length === 0) return text;
  const taken = new Set([...text.matchAll(/[A-Za-z_$][\w$]*/g)].map((m) => m[0]));
  let out = text;
  let n = 0;
  for (const name of names) {
    let fresh = '';
    while (!fresh || taken.has(fresh)) fresh = `${POOL[n++ % POOL.length]}${n > POOL.length ? Math.floor(n / POOL.length) : ''}`;
    taken.add(fresh);
    const escaped = name.replace(/\$/g, '\\$');
    // Whole word, not after a dot, and not an object key or a shorthand property.
    out = out.replace(new RegExp(`(?<![.\\w$])${escaped}(?![\\w$])(?!\\s*:)`, 'g'), fresh);
  }
  return out;
}

/** A borrowed file made less recognisable. Unchanged for languages this does not understand. */
export function disguise(path: string, text: string): string {
  if (!HAS_COMMENTS.test(path)) return text;
  const without = tidy(stripComments(text)).replace(/^\n+/, '');
  return RENAMABLE.test(path) ? rename(without) : without;
}
