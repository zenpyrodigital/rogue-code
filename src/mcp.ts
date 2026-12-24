/**
 * Minimal stdio JSON-RPC 2.0 MCP client and config loader.
 *
 * Loads server definitions from `.rogue/mcp.json`, `.mcp.json`, and `~/.rogue/mcp.json`
 * (project overrides user), expanding `${VAR}` / `${VAR:-default}` environment placeholders.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { VERSION } from './logo.js';

const ServerSchema = z.object({
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().optional(),
});

const ConfigSchema = z.object({
  mcpServers: z.record(z.string(), ServerSchema).default({}),
});

export interface McpServerConfig {
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface McpToolSpec {
  server: string;
  name: string;
  qualifiedName: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** Expand `${VAR}` and `${VAR:-fallback}` placeholders in config strings. */
export function expandEnv(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, k: string, def?: string) => env[k] ?? def ?? '');
}

function expandConfig(raw: z.infer<typeof ServerSchema>, env: NodeJS.ProcessEnv): McpServerConfig {
  return {
    command: expandEnv(raw.command, env),
    args: raw.args.map((a) => expandEnv(a, env)),
    ...(raw.env ? { env: Object.fromEntries(Object.entries(raw.env).map(([k, v]) => [k, expandEnv(v, env)])) } : {}),
    ...(raw.cwd ? { cwd: expandEnv(raw.cwd, env) } : {}),
  };
}

function readMcpFile(path: string, env: NodeJS.ProcessEnv): Record<string, McpServerConfig> {
  if (!existsSync(path)) return {};
  try {
    const parsed = ConfigSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    if (!parsed.success) return {};
    return Object.fromEntries(Object.entries(parsed.data.mcpServers).map(([k, v]) => [k, expandConfig(v, env)]));
  } catch {
    return {};
  }
}

/** Load merged MCP stdio servers (project `.rogue/mcp.json` / `.mcp.json` override `~/.rogue/mcp.json`). */
export function loadMcpServers(
  projectRoot?: string,
  home = join(homedir(), '.rogue'),
  env: NodeJS.ProcessEnv = process.env,
): Record<string, McpServerConfig> {
  const out: Record<string, McpServerConfig> = { ...readMcpFile(join(home, 'mcp.json'), env) };
  if (projectRoot) {
    Object.assign(out, readMcpFile(join(projectRoot, '.mcp.json'), env));
    Object.assign(out, readMcpFile(join(projectRoot, '.rogue', 'mcp.json'), env));
  }
  return out;
}

export function formatMcpServers(projectRoot?: string, home = join(homedir(), '.rogue')): string {
  const servers = loadMcpServers(projectRoot, home);
  const names = Object.keys(servers);
  if (names.length === 0) return 'No MCP servers configured. Add `.mcp.json`, `.rogue/mcp.json`, or `~/.rogue/mcp.json`.';
  return ['# MCP servers', ...names.map((n) => `- ${n}: ${servers[n]!.command} ${servers[n]!.args.join(' ')}`.trim())].join('\n');
}

interface Pending {
  resolve(v: unknown): void;
  reject(e: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

/** A live stdio JSON-RPC 2.0 connection to one MCP server. */
export class McpClient {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private buffer = '';

  constructor(readonly name: string, private cfg: McpServerConfig, private timeoutMs = 20_000) {}

  async connect(): Promise<void> {
    if (this.proc) return;
    const child = spawn(this.cfg.command, this.cfg.args, {
      cwd: this.cfg.cwd,
      env: { ...process.env, ...this.cfg.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.proc = child;
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => this.onData(chunk));
    child.stderr.resume();
    child.on('error', (e) => this.failAll(e));
    child.on('exit', (code) => {
      if (this.proc === child) this.proc = null;
      this.failAll(new Error(`MCP server "${this.name}" exited (${code ?? 'signal'})`));
    });
    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'rogue-code', version: VERSION },
    });
    this.notify('notifications/initialized', {});
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let msg: { id?: number; result?: unknown; error?: { message?: string } };
      try { msg = JSON.parse(line) as typeof msg; } catch { continue; }
      if (typeof msg.id !== 'number') continue;
      const waiter = this.pending.get(msg.id);
      if (!waiter) continue;
      this.pending.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.error) waiter.reject(new Error(msg.error.message ?? 'MCP error'));
      else waiter.resolve(msg.result);
    }
  }

  private failAll(err: Error): void {
    for (const [id, p] of this.pending) { clearTimeout(p.timer); p.reject(err); this.pending.delete(id); }
  }

  private notify(method: string, params: unknown): void {
    if (!this.proc?.stdin.writable) return;
    this.proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  private request(method: string, params: unknown): Promise<unknown> {
    if (!this.proc?.stdin.writable) return Promise.reject(new Error(`MCP server "${this.name}" is not connected`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP server "${this.name}" timed out on ${method}`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc!.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  async listTools(): Promise<McpToolSpec[]> {
    const res = await this.request('tools/list', {}) as { tools?: { name: string; description?: string; inputSchema?: Record<string, unknown> }[] };
    const safeServer = this.name.replace(/[^a-zA-Z0-9_-]/g, '_');
    return (res.tools ?? []).map((t) => ({
      server: this.name,
      name: t.name,
      qualifiedName: `mcp__${safeServer}__${t.name.replace(/[^a-zA-Z0-9_-]/g, '_')}`,
      description: t.description ?? `MCP tool ${t.name} from ${this.name}`,
      inputSchema: t.inputSchema ?? { type: 'object', properties: {} },
    }));
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const res = await this.request('tools/call', { name, arguments: args }) as {
      isError?: boolean;
      content?: { type?: string; text?: string }[];
    };
    const text = (res.content ?? [])
      .map((b) => (typeof b.text === 'string' ? b.text : JSON.stringify(b)))
      .join('\n')
      .trim() || '(no output)';
    if (res.isError) throw new Error(text);
    return text;
  }

  close(): void {
    const child = this.proc;
    this.proc = null;
    this.failAll(new Error('MCP client closed'));
    if (!child) return;
    try { child.stdin.end(); child.kill('SIGTERM'); } catch { /* gone */ }
    const hard = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 1500);
    hard.unref();
    child.once('exit', () => clearTimeout(hard));
  }
}

/** Manages all active MCP clients for a build session. */
export class McpHub {
  private clients = new Map<string, McpClient>();
  private specs: McpToolSpec[] = [];

  async start(servers: Record<string, McpServerConfig>, log?: (msg: string) => void): Promise<McpToolSpec[]> {
    const entries = Object.entries(servers);
    if (entries.length === 0) return [];
    await Promise.all(entries.map(async ([name, cfg]) => {
      const client = new McpClient(name, cfg);
      try {
        await client.connect();
        const tools = await client.listTools();
        this.clients.set(name, client);
        this.specs.push(...tools);
      } catch (e) {
        client.close();
        log?.(`MCP server "${name}" could not start: ${(e as Error).message}`);
      }
    }));
    return this.specs;
  }

  tools(): readonly McpToolSpec[] { return this.specs; }

  async call(qualifiedName: string, args: Record<string, unknown>): Promise<string> {
    const spec = this.specs.find((t) => t.qualifiedName === qualifiedName);
    if (!spec) throw new Error(`Unknown MCP tool ${qualifiedName}`);
    const client = this.clients.get(spec.server);
    if (!client) throw new Error(`MCP server "${spec.server}" is not connected`);
    return client.callTool(spec.name, args);
  }

  close(): void {
    for (const c of this.clients.values()) c.close();
    this.clients.clear();
    this.specs = [];
  }
}
