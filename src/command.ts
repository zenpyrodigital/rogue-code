/**
 * What a shell line does, worked out before it runs.
 *
 * Two questions, both answered from the text alone: does it change anything, and what could it
 * wreck. Nothing here is a sandbox: a command still runs in Docker even when it is called safe.
 * The rules come from Claude Code's own command analysis, cut down to what matters here.
 */

/** Things worth showing before a command runs. Empty means nothing obvious. */
const RISKS: [RegExp, string][] = [
  // Git: losing work, or rewriting history.
  [/\bgit\s+reset\s+--hard\b/, 'throws away uncommitted changes'],
  [/\bgit\s+push\b[^;&|\n]*[ \t](--force|--force-with-lease|-f)\b/, 'may overwrite history on the remote'],
  [/\bgit\s+clean\b(?![^;&|\n]*(?:-[a-zA-Z]*n|--dry-run))[^;&|\n]*-[a-zA-Z]*f/, 'permanently deletes untracked files'],
  [/\bgit\s+(checkout|restore)\s+(--\s+)?\.[ \t]*($|[;&|\n])/, 'throws away all working tree changes'],
  [/\bgit\s+stash[ \t]+(drop|clear)\b/, 'drops stashed changes for good'],
  [/\bgit\s+branch\s+(-D[ \t]|--delete\s+--force|--force\s+--delete)/, 'force-deletes a branch'],
  [/\bgit\s+(commit|push|merge)\b[^;&|\n]*--no-verify\b/, 'skips git hooks'],
  [/\bgit\s+commit\b[^;&|\n]*--amend\b/, 'rewrites the last commit'],
  // Files.
  [/(^|[;&|\n]\s*)rm\s+-[a-zA-Z]*[rR][a-zA-Z]*f|(^|[;&|\n]\s*)rm\s+-[a-zA-Z]*f[a-zA-Z]*[rR]/, 'force-removes a folder'],
  [/(^|[;&|\n]\s*)rm\s+-[a-zA-Z]*[rR]/, 'removes a folder'],
  [/(^|[;&|\n]\s*)rm\s+-[a-zA-Z]*f/, 'force-removes files'],
  [/(^|[;&|\n]\s*)rm\s+[^;&|\n]*(\s|^)\/(?!app)/, 'removes a path outside the app folder'],
  [/(^|[;&|\n]\s*)chmod\s+(-R\s+)?[0-7]*777/, 'opens permissions to everyone'],
  [/(^|[;&|\n]\s*)chown\b/, 'changes the owner'],
  // Code from the internet, run blind.
  [/\b(curl|wget)\b[^;&|\n]*\|\s*(sudo\s+)?(ba)?sh\b/, 'pipes the internet into a shell'],
  // Escaping the sandbox.
  [/(^|[;&|\n]\s*)docker\s/, 'talks to Docker outside the container'],
  [/(^|[;&|\n]\s*)sudo\s/, 'runs as root'],
  // Data.
  [/\b(DROP|TRUNCATE)\s+(TABLE|DATABASE|SCHEMA)\b/i, 'drops or truncates database objects'],
  [/\bDELETE\s+FROM\s+\w+[ \t]*(;|"|'|\n|$)/i, 'deletes every row of a table'],
  [/\bkubectl\s+delete\b/, 'deletes cluster resources'],
  [/\bterraform\s+destroy\b/, 'destroys infrastructure'],
  // Writes that land outside the folder the app lives in.
  [/(^|[;&|\n]\s*)(mv|cp|ln|touch|mkdir)\s+[^;&|\n]*\s(\/(?!app\/)|\.\.\/)/, 'may write outside the app folder'],
  [/(^|[;&|\n]\s*)tee\s+[^;&|\n]*\s(\/(?!app\/)|\.\.\/)/, 'may write outside the app folder'],
];

export function risks(command: string): string[] {
  return [...new Set(RISKS.filter(([re]) => re.test(command)).map(([, why]) => why))];
}

/** Commands that only ever read. Everything else asks. */
const READ_ONLY = new Set(`ls pwd cd echo date cal uptime cat head tail wc stat strings hexdump od nl
id uname free df du locale groups nproc basename dirname realpath cut paste tr column tac rev fold
expand unexpand fmt comm cmp numfmt readlink diff true false sleep which type expr test getconf seq
tsort pr whoami hostname printenv file find grep egrep fgrep rg awk jq tree` .split(/\s+/));

/** Flags that turn an otherwise harmless command into a writing one. */
const WRITE_FLAGS: Record<string, RegExp> = {
  sort: /^(-o|--output)/,
  date: /^(-s|--set)/,
  find: /^(-delete|-exec|-execdir|-ok|-fprint|-fprint0|-fls)$/,
  hostname: /^[^-]/,
  awk: /^inplace$/,
};

/** Git subcommands that only read. */
const GIT_READ = new Set(['status', 'log', 'diff', 'show', 'blame', 'rev-parse', 'rev-list', 'describe',
  'shortlog', 'ls-files', 'ls-tree', 'cat-file', 'remote', 'tag', 'reflog', 'show-ref', 'whatchanged',
  'name-rev', 'merge-base', 'grep', 'for-each-ref', 'version']);

/** Words in front of the real command that do not change what it does. */
const WRAPPERS = new Set(['sudo', 'time', 'command', 'builtin', 'nohup']);

/** Split into the separate commands a line runs, keeping quoted text whole. */
export function segments(command: string): string[] {
  const out: string[] = [];
  let part = '';
  let quote = '';
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (c === '\\' && quote !== "'") { part += c + (command[++i] ?? ''); continue; }
    if (quote) { if (c === quote) quote = ''; part += c; continue; }
    if (c === "'" || c === '"') { quote = c; part += c; continue; }
    if (c === ';' || c === '|' || c === '&' || c === '\n') { out.push(part); part = ''; continue; }
    part += c;
  }
  out.push(part);
  return out.map((s) => s.trim()).filter(Boolean);
}

/** Text that still expands at run time: everything outside single quotes, double quotes included. */
function expandable(command: string): string {
  return command.replace(/\\[\s\S]/g, '').replace(/'[^']*'/g, '');
}

/** Text where a glob could land: outside every kind of quote. */
function unquoted(command: string): string {
  return command.replace(/\\[\s\S]/g, '').replace(/"[^"]*"|'[^']*'/g, '');
}

/** A command that only reads: no file written, nothing expanded that could turn into writing flags. */
export function readOnly(command: string): boolean {
  const bare = command.trim().replace(/\s(2>&1|2?>&?\/dev\/null|>\s*\/dev\/null|2?>>?\s*\/dev\/null)+$/g, '');
  if (!bare) return false;
  // `$(...)`, backticks and variables expand to text nobody has checked.
  if (/\$\(|`|\$/.test(expandable(bare))) return false;
  if (/[*?[\]]/.test(unquoted(bare))) return false;
  // Any redirection other than the discarded ones above writes a file.
  if (/>/.test(unquoted(bare))) return false;

  const parts = segments(bare);
  if (parts.length === 0) return false;
  return parts.every(oneIsReadOnly);
}

function oneIsReadOnly(segment: string): boolean {
  let words = segment.split(/\s+/).filter(Boolean);
  // Skip `sudo`, `time`, `env A=1` and friends, which only pass the command along.
  for (;;) {
    const w = words[0];
    if (w === undefined) return false;
    if (WRAPPERS.has(w)) { words = words.slice(1); continue; }
    if (w === 'env' || /^[A-Z_][A-Z0-9_]*=/.test(w)) { words = words.slice(1); continue; }
    break;
  }
  const base = words[0]!;
  const args = words.slice(1);

  if (base === 'git') {
    const [sub, ...rest] = args;
    if (!sub || !GIT_READ.has(sub)) {
      // Listing branches is a read; changing them is not.
      if (sub === 'branch' && rest.every((a) => /^(-[avrl]+|--list|--show-current|--all|--verbose)$/.test(a))) return true;
      if (sub === 'stash' && (rest[0] === 'list' || rest.length === 0)) return true;
      // Reading one value or listing: `git config --get user.name`. Writing one has no such flag.
      if (sub === 'config') return rest.length === 0 || rest.some((a) => /^(-l|--list|--get|--get-all|--get-regexp|--show-origin|--show-scope)$/.test(a));
      return false;
    }
    // These can run code set up in the project's own config.
    if (args.some((a) => /^(-c[\s=]|--exec-path|--config-env)/.test(a))) return false;
    // `git remote add` and `git tag v1` write.
    if (sub === 'remote' && !['', '-v', '--verbose', 'show', 'get-url'].includes(rest[0] ?? '')) return false;
    if (sub === 'tag' && rest.some((a) => !a.startsWith('-'))) return false;
    return true;
  }

  if (!READ_ONLY.has(base)) return false;
  const flag = WRITE_FLAGS[base];
  return !(flag && args.some((a) => flag.test(a)));
}

export interface CommandRead { readOnly: boolean; risks: string[] }

/** Everything known about a command before it runs. */
export function analyse(command: string): CommandRead {
  return { readOnly: readOnly(command), risks: risks(command) };
}
