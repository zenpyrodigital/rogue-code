import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  clearMemories, forgetMemory, formatMemories, MAX_ENTRYPOINT_LINES, memoryDir,
  memoryPrompt, readMemory, saveMemory, scanMemories, truncateEntrypoint,
} from '../src/memory.js';
import { tmp } from './helpers.js';

test('truncateEntrypoint caps lines and bytes cleanly with a warning', () => {
  const short = truncateEntrypoint('- [One](one.md) — fine');
  assert.equal(short.wasLineTruncated, false);
  assert.equal(short.wasByteTruncated, false);

  const many = Array.from({ length: MAX_ENTRYPOINT_LINES + 20 }, (_, i) => `- line ${i}`).join('\n');
  const cut = truncateEntrypoint(many);
  assert.equal(cut.wasLineTruncated, true);
  assert.match(cut.content, /WARNING: MEMORY\.md/);
  assert.doesNotMatch(cut.content, new RegExp(`line ${MAX_ENTRYPOINT_LINES + 10}`));
});

test('saveMemory, scanMemories, readMemory, forgetMemory, and memoryPrompt work end to end', () => {
  const proj = tmp();
  const home = tmp();
  const dir = memoryDir(proj, home);

  saveMemory(dir, { name: 'Testing rule', description: 'Run real DB in integration tests', type: 'feedback', body: 'Always hit SQLite in tests.' });
  saveMemory(dir, { name: 'Deploy target', description: 'Fly.io staging app', type: 'reference', body: 'Staging runs on fly.io.' });
  // Updating same name should replace, not duplicate, in MEMORY.md.
  saveMemory(dir, { name: 'Testing rule', description: 'Run real SQLite in tests', type: 'feedback', body: 'Updated rule.' });

  const list = scanMemories(dir);
  assert.equal(list.length, 2);
  assert.match(readMemory(dir, 'Testing rule') ?? '', /Updated rule/);

  const prompt = memoryPrompt(proj, home);
  assert.match(prompt, /Run real SQLite in tests/);
  assert.match(prompt, /Fly\.io staging app/);
  assert.match(formatMemories(dir), /\[feedback\] Testing rule/);

  const removed = forgetMemory(dir, 'deploy');
  assert.deepEqual(removed, ['deploy-target.md']);
  assert.equal(scanMemories(dir).length, 1);

  assert.equal(clearMemories(dir), 1);
  assert.equal(scanMemories(dir).length, 0);
});
