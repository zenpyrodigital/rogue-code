import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { expandEnv, formatMcpServers, loadMcpServers, McpHub } from '../src/mcp.js';
import { tmp } from './helpers.js';

const MOCK_SERVER = `
const rl = require('readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0' } } }) + '\\n');
  } else if (m.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'echo', description: 'Echo text', inputSchema: { type: 'object', properties: { msg: { type: 'string' } } } }] } }) + '\\n');
  } else if (m.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text: 'echo: ' + (m.params.arguments.msg || '') }] } }) + '\\n');
  }
});
`;

test('loadMcpServers merges configs, expands env vars, and prefers project over user', () => {
  const proj = tmp();
  const home = tmp();
  writeFileSync(join(home, 'mcp.json'), JSON.stringify({
    mcpServers: {
      shared: { command: 'node', args: ['old.js'] },
      userOnly: { command: 'node', args: ['${SCRIPT:-fallback.js}'] },
    },
  }));
  mkdirSync(join(proj, '.rogue'), { recursive: true });
  writeFileSync(join(proj, '.rogue', 'mcp.json'), JSON.stringify({
    mcpServers: {
      shared: { command: 'node', args: ['new.js'], env: { API_KEY: '${TEST_KEY}' } },
    },
  }));

  const servers = loadMcpServers(proj, home, { TEST_KEY: 'secret123' });
  assert.deepEqual(servers.shared!.args, ['new.js']);
  assert.equal(servers.shared!.env!.API_KEY, 'secret123');
  assert.deepEqual(servers.userOnly!.args, ['fallback.js']);
  assert.equal(expandEnv('${X:-def}', {}), 'def');
  assert.match(formatMcpServers(proj, home), /shared: node new\.js/);
});

test('McpHub connects to a stdio JSON-RPC server, lists tools, calls them, and closes cleanly', async () => {
  const dir = tmp();
  const script = join(dir, 'server.cjs');
  writeFileSync(script, MOCK_SERVER);

  const hub = new McpHub();
  try {
    const tools = await hub.start({ demo: { command: process.execPath, args: [script] } });
    assert.equal(tools.length, 1);
    assert.equal(tools[0]!.qualifiedName, 'mcp__demo__echo');
    const out = await hub.call('mcp__demo__echo', { msg: 'hello mcp' });
    assert.equal(out, 'echo: hello mcp');
  } finally {
    hub.close();
  }
});
