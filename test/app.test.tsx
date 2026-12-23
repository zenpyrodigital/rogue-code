import assert from 'node:assert/strict';
import { test } from 'node:test';
import { render } from 'ink-testing-library';
import { App } from '../src/app.js';
import { Controller } from '../src/controller.js';
import { newState } from '../src/store.js';

const tick = () => new Promise((r) => setTimeout(r, 40));
test('menus, typing and switching modes', async () => {
  const c = new Controller('plan'); c.update(newState('x', 'plan', 10));
  const t = render(<App c={c} onQuit={() => {}} />);
  await tick();
  const picked = c.choose('Which?', [{ value: 'a', label: 'First' }, { value: 'b', label: 'Second' }]);
  await tick(); t.stdin.write('\x1b[B'); await tick(); t.stdin.write('\r');
  assert.equal(await picked, 'b');
  const typed = c.ask('Name?'); await tick(); t.stdin.write('helo'); await tick(); t.stdin.write('\x1b[D'); await tick(); t.stdin.write('l'); await tick(); t.stdin.write('\r');
  assert.equal(await typed, 'hello');
  let left = false; void c.leftPlanMode().then(() => { left = true; });
  await tick(); assert.equal(left, false);
  t.stdin.write('\x1b[Z'); await tick();
  assert.equal(c.mode(), 'approve'); assert.equal(left, true);
  assert.match(t.lastFrame()!, /APPROVE/);
  t.unmount();
});
