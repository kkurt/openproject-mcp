/** Build the --mcp-config payload that wires our MCP server into spawned Claude Code. */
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
