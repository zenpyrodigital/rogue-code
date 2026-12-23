import { PassThrough, Writable } from 'node:stream';
import { render as inkRender } from 'ink';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToString } from 'ink';
import { render } from 'ink-testing-library';
import { App } from '../src/app.js';
import { Controller } from '../src/controller.js';
import { LOGO } from '../src/logo-data.js';
import { Banner, FRAMES, VERSION } from '../src/logo.js';
import { watchResize, wrappedRows } from '../src/resize.js';
import { newState } from '../src/store.js';

const tick = () => new Promise((r) => setTimeout(r, 40));
/** Wait for the screen to show something, so a busy machine cannot fail the test. */
const until = async (ok: () => boolean) => { for (let i = 0; i < 200; i++) { if (ok()) return void await tick(); await tick(); } assert.fail('never appeared'); };
test('menus, typing and switching modes', async () => {
  const c = new Controller('plan'); c.update(newState('x', 'plan', 10));
  const t = render(<App c={c} onQuit={() => {}} />);
  const sees = (re: RegExp) => until(() => re.test((t.lastFrame() ?? '').replace(/\x1b\[[0-9;]*m/g, '')));
  await sees(/PLAN/);
  const picked = c.choose('Which?', [{ value: 'a', label: 'First' }, { value: 'b', label: 'Second' }]);
  await sees(/❯ 1\. First/); t.stdin.write('\x1b[B'); await sees(/❯ 2\. Second/); t.stdin.write('\r');
  assert.equal(await picked, 'b');
  const typed = c.ask('Name?'); await sees(/Name\?/); t.stdin.write('helo'); await sees(/› helo/); t.stdin.write('\x1b[D'); await tick(); t.stdin.write('l'); await sees(/› hello/); t.stdin.write('\r');
  assert.equal(await typed, 'hello');
  let left = false; void c.leftPlanMode().then(() => { left = true; });
  await tick(); assert.equal(left, false);
  t.stdin.write('\x1b[Z'); await sees(/APPROVE/);
  assert.equal(c.mode(), 'approve'); assert.equal(left, true);
  assert.match(t.lastFrame()!, /APPROVE/);
  t.unmount();
});
test('logo: art is even, frames keep their size, and small terminals get less', () => {
  assert.ok(LOGO.length % 2 === 0 && LOGO.every((r) => r.length === LOGO[0]!.length));
  for (const f of FRAMES) { assert.equal(f.rows.length, 12); assert.ok(f.rows.every((r) => r.length === 14), f.rows.join('\n')); }
  const at = (columns: number, color = true) => renderToString(<Banner columns={columns} color={color} />, { columns });
  assert.ok(at(100).includes(`v${VERSION}`) && at(100).split('\n').length > at(100, false).split('\n').length);
  for (const w of [100, 60, 59, 30, 20]) assert.ok(at(w).includes(VERSION), String(w));
  assert.match(at(20), /Rogue Code/);
});
test('the devil laughs while Rogue works, and steps aside for a question', async () => {
  const c = new Controller('auto'); const t = render(<App c={c} onQuit={() => {}} />);
  c.busy('Judging the fit'); await until(() => t.frames.some((f) => /ha ha/.test(f)));
  assert.match(t.lastFrame()!, /Judging the fit/); assert.ok(t.frames.some((f) => /ha ha/.test(f)));
  void c.ask('Name?'); await tick(); assert.doesNotMatch(t.lastFrame()!, /Judging/);
  t.unmount();
});
test('rows added by wrapping are counted, ignoring colours', () => {
  assert.equal(wrappedRows('\x1b[31m' + '─'.repeat(100) + '\x1b[39m\nshort\n' + 'x'.repeat(100), 99), 2);
  assert.equal(wrappedRows('─'.repeat(100), 100), 0);
  assert.equal(wrappedRows('─'.repeat(100), 30), 3);
  assert.equal(wrappedRows('日本', 3), 1);
});
test('after a resize the window is cleared and everything is printed again, once', async () => {
  let written = '';
  const out = Object.assign(new Writable({ write(chunk, _, next) { written += chunk; next(); } }), { isTTY: true, columns: 100, rows: 40 }) as unknown as NodeJS.WriteStream;
  const c = new Controller('approve'); c.log('info', 'an earlier message');
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const app = inkRender(<App c={c} onQuit={() => {}} color={false} onResized={watchResize(out)} />, { stdout: out, stdin: Object.assign(new PassThrough(), { isTTY: true, setRawMode() {}, ref() {}, unref() {} }) as unknown as NodeJS.ReadStream, interactive: true, patchConsole: false });
  await wait(100);
  written = '';
  for (const columns of [90, 80, 70]) { out.columns = columns; out.emit('resize'); await wait(20); }
  assert.ok(!written.includes('\x1b[2J'), 'not while it is still changing');
  for (let i = 0; i < 100 && !written.includes('an earlier message'); i++) await wait(20);
  await wait(100);
  assert.equal(written.split('\x1b[2J').length - 1, 1);
  assert.equal(written.split('\x1b[2J')[1]!.split('an earlier message').length - 1, 1);
  app.unmount();
});
