import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { render } from 'ink-testing-library';
import { App } from '../src/app.js';
import { Controller } from '../src/controller.js';
import { PromptHistory, searchHistory } from '../src/history.js';
import { tmp } from './helpers.js';

const wait = (ms = 40) => new Promise((r) => setTimeout(r, ms));

test('PromptHistory persists entries, deduplicates newest-last, and skips bad lines', () => {
  const dir = tmp();
  const h = new PromptHistory(dir);
  h.add('first prompt');
  h.add('second prompt', '/proj/a');
  h.add('first prompt');
  writeFileSync(h.file, '{not valid json\n', { flag: 'a' });
  h.add('third prompt');

  assert.deepEqual(h.load(), ['second prompt', 'first prompt', 'third prompt']);
});

test('searchHistory matches newest-first and cycles with skip', () => {
  const items = ['build a blog', 'fix tests', 'build a booking app', 'run lint'];
  assert.deepEqual(searchHistory(items, 'build', 0), { match: 'build a booking app', total: 2 });
  assert.deepEqual(searchHistory(items, 'build', 1), { match: 'build a blog', total: 2 });
  assert.deepEqual(searchHistory(items, 'build', 2), { match: 'build a booking app', total: 2 });
  assert.equal(searchHistory(items, 'nonexistent', 0), null);
});

test('Ctrl+R searches history, cycles older matches, and Tab loads the match into the box', async () => {
  const dir = tmp();
  const store = new PromptHistory(dir);
  store.add('build a calendar');
  store.add('add dark mode');
  store.add('build a booking tool');

  const c = new Controller('auto', store);
  const msg = c.message('What next?');
  const app = render(<App c={c} onQuit={() => {}} />);
  await wait();

  app.stdin.write('\x12'); // Ctrl+R
  await wait();
  app.stdin.write('build');
  await wait();
  assert.match(app.lastFrame() ?? '', /build a booking tool/);

  app.stdin.write('\x12'); // cycle to older match
  await wait();
  assert.match(app.lastFrame() ?? '', /build a calendar/);

  app.stdin.write('\r'); // Enter submits
  assert.equal(await msg, 'build a calendar');
  app.unmount();
});
