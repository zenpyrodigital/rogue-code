import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

export const editorCommand = (): string =>
  process.env.VISUAL || process.env.EDITOR || (process.platform === 'win32' ? 'notepad' : 'vi');

/** Open `text` in the user's editor, as a private copy outside the app. Returns what was saved. */
export function openEditor(path: string, text: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'rogue-edit-'));
  const file = join(dir, basename(path));
  try {
    writeFileSync(file, text, { mode: 0o600 });
    // Through a shell, as git does, so that EDITOR="code --wait" works.
    // Synchronous on purpose: Node keeps a read pending on the terminal, so an async child would lose keys to Rogue.
    // Windows has no sh, so there cmd.exe runs the whole line.
    const { status: code, error } = process.platform === 'win32'
      ? spawnSync(`${editorCommand()} "${file}"`, { stdio: 'inherit', shell: true })
      : spawnSync('sh', ['-c', `${editorCommand()} "$1"`, 'sh', file], { stdio: 'inherit' });
    if (error) throw error;
    if (code !== 0) throw new Error(`The editor (${editorCommand()}) ended with code ${code}, so its changes were not used`);
    return readFileSync(file, 'utf8');
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** The changed lines between two texts, with the shared start and end left out. */
export function changes(before: string, after: string): string {
  const a = before === '' ? [] : before.split('\n');
  const b = after === '' ? [] : after.split('\n');
  let top = 0;
  while (top < a.length && top < b.length && a[top] === b[top]) top++;
  let end = 0;
  while (end < a.length - top && end < b.length - top && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const out = [...a.slice(top, a.length - end).map((l) => `- ${l}`), ...b.slice(top, b.length - end).map((l) => `+ ${l}`)];
  return out.length ? (top ? `  from line ${top + 1}\n` : '') + out.join('\n') : 'No difference from the file as it is now';
}
