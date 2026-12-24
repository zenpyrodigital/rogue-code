import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { SleepGuard } from '../src/sleep.js';

function fakeSpawn() {
  const calls: { cmd: string; args: string[]; killed: string[] }[] = [];
  const spawn = ((cmd: string, args: string[]) => {
    const rec = { cmd, args, killed: [] as string[] };
    calls.push(rec);
    const ee = new EventEmitter() as EventEmitter & { unref(): void; kill(sig: string): boolean };
    ee.unref = () => {};
    ee.kill = (sig: string) => { rec.killed.push(sig); ee.emit('exit'); return true; };
    return ee;
  }) as unknown as typeof import('node:child_process').spawn;
  return { calls, spawn };
}

test('SleepGuard reference-counts caffeinate on darwin', () => {
  const { calls, spawn } = fakeSpawn();
  const guard = new SleepGuard({ platform: 'darwin', env: {}, spawn });

  guard.start();
  guard.start();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.cmd, 'caffeinate');
  assert.deepEqual(calls[0]!.args, ['-i', '-t', '300']);

  guard.stop();
  assert.equal(guard.active, true);
  assert.equal(calls[0]!.killed.length, 0);

  guard.stop();
  assert.equal(guard.active, false);
  assert.deepEqual(calls[0]!.killed, ['SIGKILL']);
});

test('SleepGuard is a no-op outside darwin or when disabled', () => {
  const { calls, spawn } = fakeSpawn();
  const linux = new SleepGuard({ platform: 'linux', env: {}, spawn });
  linux.start();
  linux.stop();

  const disabled = new SleepGuard({ platform: 'darwin', env: { ROGUE_NO_SLEEP_PREVENT: '1' }, spawn });
  disabled.start();
  disabled.stop();

  assert.equal(calls.length, 0);
});
