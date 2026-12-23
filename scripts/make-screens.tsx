// Draws the terminal pictures in the README with Rogue's own interface and made-up content.
// Run from the project folder: FORCE_COLOR=3 npx tsx scripts/make-screens.tsx
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderToString } from 'ink';
import { App } from '../src/app.js';
import { Controller } from '../src/controller.js';
import { Settings } from '../src/providers.js';
import { Setup } from '../src/setup.js';
import { newState } from '../src/store.js';
import type { Mode, State, Vetted } from '../src/types.js';
import { show } from '../src/workflow.js';

const COLS = 100, W = 8.4, H = 18, PAD = 16, BAR = 34;
const FG = '#d8dee9', BG = '#1b1e26';
const COLORS = ['#3b4252', '#f05b5b', '#7fd88f', '#e5c07b', '#6ea8fe', '#c792ea', '#5fd7e6', '#e5e9f0'];
const BRIGHT = ['#7b8394', '#ff7b7b', '#9ff0ad', '#ffe08a', '#93c0ff', '#dcb0ff', '#8cecf7', '#ffffff'];
const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const BLOCKS = '▀▄█─│╭╮╰╯━';

interface Look { fg?: string; bg?: string; bold?: boolean; dim?: boolean; inverse?: boolean }
function style(look: Look, codes: number[]): Look {
  const l = { ...look };
  for (let i = 0; i < codes.length; i++) {
    const c = codes[i]!;
    if (c === 0) return {};
    if (c === 1) l.bold = true; else if (c === 2) l.dim = true; else if (c === 22) l.bold = l.dim = false;
    else if (c === 7) l.inverse = true; else if (c === 27) l.inverse = false;
    else if (c === 39) l.fg = undefined; else if (c === 49) l.bg = undefined;
    else if (c >= 30 && c < 38) l.fg = COLORS[c - 30]; else if (c >= 90 && c < 98) l.fg = BRIGHT[c - 90];
    else if ((c === 38 || c === 48) && codes[i + 1] === 2) { const rgb = `rgb(${codes.slice(i + 2, i + 5).join(',')})`; if (c === 38) l.fg = rgb; else l.bg = rgb; i += 4; }
    else if (c >= 40 && c < 48) l.bg = COLORS[c - 40];
  }
  return l;
}

function svg(ansi: string, title: string): string {
  const rows = ansi.replace(/\n+$/, '').split('\n');
  const out: string[] = [];
  const rect = (x: number, y: number, w: number, h: number, fill: string, o = ''): void => { out.push(`<rect x="${+x.toFixed(2)}" y="${+y.toFixed(2)}" width="${+w.toFixed(2)}" height="${+h.toFixed(2)}" fill="${fill}"${o}/>`); };
  let look: Look = {};
  rows.forEach((row, r) => {
    const y = BAR + PAD + r * H;
    let col = 0;
    for (const part of row.split(/(\x1b\[[\d;]*m)/)) {
      const m = /^\x1b\[([\d;]*)m$/.exec(part);
      if (m) { look = style(look, (m[1] || '0').split(';').map(Number)); continue; }
      const fg = look.inverse ? look.bg ?? BG : look.fg ?? FG;
      const bg = look.inverse ? look.fg ?? FG : look.bg;
      const o = look.dim ? ' opacity="0.55"' : '';
      for (const run of part.match(new RegExp(`([${BLOCKS}])\\1*|[\\x20-\\x7e]+|[^\\x20-\\x7e]`, 'gu')) ?? []) {
        const n = [...run].length, x = PAD + col * W, w = n * W;
        if (bg) rect(x, y, w, H, bg, ' shape-rendering="crispEdges"');
        const crisp = ` shape-rendering="crispEdges"${o}`;
        const line = (d: string): void => { out.push(`<path d="${d}" fill="none" stroke="${fg}" stroke-width="1.2"${o}/>`); };
        const cx = x + W / 2, cy = y + H / 2;
        if (run[0] === '▀') rect(x, y, w, H / 2, fg, crisp);
        else if (run[0] === '▄') rect(x, y + H / 2, w, H / 2, fg, crisp);
        else if (run[0] === '█') rect(x, y, w, H, fg, crisp);
        else if (run[0] === '─' || run[0] === '━') rect(x, cy - (run[0] === '━' ? 1 : 0.6), w, run[0] === '━' ? 2 : 1.2, fg, o);
        else if (run[0] === '│') for (let i = 0; i < n; i++) line(`M${cx + i * W} ${y}v${H}`);
        else if (run[0] === '╭') line(`M${cx} ${y + H}v-4q0 -5 ${W / 2} -5`);
        else if (run[0] === '╮') line(`M${cx} ${y + H}v-4q0 -5 -${W / 2} -5`);
        else if (run[0] === '╰') line(`M${cx} ${y}v4q0 5 ${W / 2} 5`);
        else if (run[0] === '╯') line(`M${cx} ${y}v4q0 5 -${W / 2} 5`);
        else {
          // Symbols often come from another font, so each stands alone, and SVG may drop repeated spaces, so split there.
          // textLength keeps the columns aligned whatever monospace font the reader has.
          for (const t of run.matchAll(/\S+( \S+)*/g)) out.push(`<text x="${+(x + t.index * W).toFixed(2)}" y="${y + 13.5}" textLength="${+([...t[0]].length * W).toFixed(2)}" fill="${fg}"${look.bold ? ' font-weight="700"' : ''}${o}>${esc(t[0])}</text>`);
        }
        col += n;
      }
    }
  });
  const width = PAD * 2 + COLS * W, height = BAR + PAD * 2 + rows.length * H;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img" aria-label="${esc(title)}" font-family="ui-monospace, SFMono-Regular, Menlo, Consolas, 'DejaVu Sans Mono', monospace" font-size="14" xml:space="preserve">
<rect width="${width}" height="${height}" rx="10" fill="${BG}"/><path d="M0 ${BAR}V10a10 10 0 0 1 10-10H${width - 10}a10 10 0 0 1 10 10V${BAR}z" fill="#2a2e39"/>
<circle cx="20" cy="17" r="6" fill="#ff5f57"/><circle cx="40" cy="17" r="6" fill="#febc2e"/><circle cx="60" cy="17" r="6" fill="#28c840"/>
<text x="${width / 2}" y="22" text-anchor="middle" fill="#9aa3b5" font-size="13">rogue</text>
${out.join('\n')}
</svg>
`;
}

function draw(file: string, title: string, c: Controller, banner = false): void {
  let s = renderToString(<App c={c} onQuit={() => {}} columns={COLS} />, { columns: COLS });
  // Only the first picture needs the logo.
  if (!banner) s = s.slice(s.indexOf('\n', s.indexOf('Borrow boldly')) + 1).replace(/^(.*▀.*\n)+/, '').replace(/^(\s*\n)+/, '');
  writeFileSync(join('assets', file), svg(s, title));
}

const ui = (mode: Mode = 'approve', brain = ''): Controller => { const c = new Controller(mode); c.brain = brain; return c; };
mkdirSync('assets', { recursive: true });
{
  const c = ui('approve', 'claude-opus-5-6');
  c.log('info', 'Tell Rogue what you want to build. It asks what it needs to know, then finds open source projects to build it from.');
  void c.message('What do you want to build?');
  draw('screen-home.svg', 'Rogue Code opening screen: a devil logo and a text box asking what you want to build', c, true);
}
{
  const c = ui();
  void new Setup(c, new Settings(mkdtempSync(join(tmpdir(), 'rogue-screens-')), {})).run();
  c.prompts[0]!.done({ value: 'evil' });
  await new Promise((r) => setTimeout(r, 20));
  draw('screen-setup.svg', 'The setup wizard in evil mode, listing local models, providers and custom endpoints', c);
}
const state = (step: State['step'], done = 0, all = 0): State => ({ ...newState('', 'approve', 10), step, spentUsd: 0.84, tasks: Array.from({ length: all }, (_, i) => ({ status: i < done ? 'done' : 'todo' })) });
{
  const c = ui('approve', 'claude-opus-5-6');
  c.log('you', 'a booking system for my barber shop');
  c.log('step', 'goal');
  c.log('you', 'How many barbers take bookings? 2 to 5');
  c.log('you', 'Should clients pay when they book? No, they pay in the shop');
  c.log('step', 'scout');
  c.log('step', 'vet');
  const found = (score: number, repo: string, part: string, id: string, tier: Vetted['license']['tier'], stars: number, note: string): Vetted => ({ score, repo, part, license: { id, tier }, stars, note, upkeep: 9, security: 7, description: '', url: '', pushedAt: '', archived: false, sizeKb: 1, sha: '', fit: 9, extract: 8 });
  c.log('doc', show.vetted([found(88, 'example/calendar', 'calendar', 'MIT', 'permissive', 4200, 'Day and week views that are easy to lift out.'), found(71, 'example/booking-app', 'whole app', 'AGPL-3.0', 'copyleft', 9100, 'Close match, but much larger than you need.')]));
  c.log('step', 'propose');
  c.update(state('propose'));
  void c.pick('Which stack?', [
    { value: 'a', label: 'Compose: calendar, reminders and a small admin page', hint: 'recommended' },
    { value: 'b', label: 'Fork: start from a complete booking app', hint: '15% new code' },
    { value: 'c', label: 'Lean: a small server with ordinary libraries', hint: '80% new code' },
    { value: 'd', label: 'Stop here' }], 'or type what to change');
  draw('screen-stacks.svg', 'Rogue asks about a barber shop booking app, finds projects and offers three stacks', c);
}
{
  const c = ui('approve', 'evil: my-uncensored-model > claude-sonnet-5-6');
  c.log('info', 'Task 2/5: Booking page');
  c.log('info', 'claude-sonnet-5-6 (Anthropic (Claude)) takes: Build the booking page');
  c.log('agent', 'I will reuse the calendar from the approved stack and add a form for open times.');
  c.log('tool', 'Borrowed example/calendar/src/grid.js -> vendor/calendar/grid.js');
  c.update(state('build', 1, 5));
  void c.pick('Write public/booking.js', [{ value: 'y', label: 'Accept' }, { value: 'e', label: 'Edit the file', hint: 'opens your editor' }, { value: 'a', label: 'Always allow file edits' }, { value: 'n', label: 'Reject' }], 'or type what to do instead',
    "+ import { grid } from '../vendor/calendar/grid.js';\n+\n+ const slots = await (await fetch('/api/slots')).json();\n+ grid(document.querySelector('#days'), slots, book);");
  draw('screen-evil.svg', 'Evil mode: a regular model builds the booking page and Rogue asks before writing a file', c);
}
process.exit(0);
