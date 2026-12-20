/** Build the --mcp-config payload that wires our MCP server into spawned Claude Code. */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface McpServerEntry {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface McpConfigFile {
  mcpServers: Record<string, McpServerEntry>;
}

export interface BuildMcpConfigOptions {
  /** Absolute path to the MCP server bin (dist/bin.js). */
  serverPath: string;
  url: string;
  apiKey: string;
  /** true blocks all writes from sub-agents; the orchestrator always passes true and does its own writes. */
  readOnly: boolean;
  protectedTransitions: string[];
  /** Node executable to launch the server with. Defaults to the current node. */
  nodePath?: string;
}

export function buildMcpConfig(opts: BuildMcpConfigOptions): McpConfigFile {
  return {
    mcpServers: {
      openproject: {
        command: opts.nodePath ?? process.execPath,
        args: [opts.serverPath],
        env: {
          OPENPROJECT_URL: opts.url,
          OPENPROJECT_API_KEY: opts.apiKey,
          OPENPROJECT_READONLY: String(opts.readOnly),
          OPENPROJECT_PROTECTED_TRANSITIONS: opts.protectedTransitions.join(','),
        },
      },
    },
  };
}

/**
 * Resolve the MCP server bin: the release bundle ships it next to the orchestrator as
 * openproject-mcp.js; in the workspace it is dist/bin.js of @openproject-agent/mcp.
 */
export function resolveMcpServerBin(moduleDir: string = dirname(fileURLToPath(import.meta.url))): string {
  const bundled = join(moduleDir, 'openproject-mcp.js');
  if (existsSync(bundled)) return bundled;
  const require = createRequire(import.meta.url);
  const indexPath = require.resolve('@openproject-agent/mcp');
  return join(dirname(indexPath), 'bin.js');
}

/** Starts the server process; node's `spawn` fits, tests pass a fake. */
export type SpawnServer = (
  command: string,
  args: string[],
  options: { stdio: 'inherit' },
) => {
  once(event: 'error', listener: (err: Error) => void): unknown;
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
};

export interface RunMcpServerOptions {
  spawn?: SpawnServer;
  /** Defaults to resolveMcpServerBin(). */
  serverPath?: string;
  /** Defaults to the current node. */
  nodePath?: string;
}

/**
 * Run the MCP server in the foreground on this process's stdio, so the MCP client talks to it
 * directly (`openproject-agent mcp` = `openproject-mcp`). Resolves the server's exit code, 1 when
 * a signal ended it; rejects when it cannot be started.
 */
export function runMcpServer(args: string[], options: RunMcpServerOptions = {}): Promise<number> {
  const start = options.spawn ?? spawn;
  const child = start(options.nodePath ?? process.execPath, [options.serverPath ?? resolveMcpServerBin(), ...args], {
    stdio: 'inherit',
  });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => resolve(code ?? 1));
  });
}
