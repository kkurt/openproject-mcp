import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfigFromEnv } from '@openproject-agent/mcp';
import { buildMcpConfig, resolveMcpServerBin } from '@openproject-agent/orchestrator';

describe('buildMcpConfig', () => {
  it('wires the server command, args and env (read-only for sub-agents)', () => {
    const cfg = buildMcpConfig({
      serverPath: '/x/dist/bin.js',
      url: 'https://op.test',
      apiKey: 'secret',
      readOnly: true,
      protectedTransitions: ['Closed', 'Rejected'],
      nodePath: '/usr/bin/node',
    });
    expect(cfg.mcpServers.openproject.command).toBe('/usr/bin/node');
    expect(cfg.mcpServers.openproject.args).toEqual(['/x/dist/bin.js']);
    expect(cfg.mcpServers.openproject.env).toEqual({
      OPENPROJECT_URL: 'https://op.test',
      OPENPROJECT_API_KEY: 'secret',
      OPENPROJECT_READONLY: 'true',
      OPENPROJECT_PROTECTED_TRANSITIONS: 'Closed,Rejected',
    });
  });

  it('hands an empty protectedTransitions to the server as "protect nothing", not the defaults', () => {
    const cfg = buildMcpConfig({
      serverPath: '/x/dist/bin.js',
      url: 'https://op.test',
      apiKey: 'secret',
      readOnly: true,
      protectedTransitions: [],
    });
    expect(loadConfigFromEnv(cfg.mcpServers.openproject.env).protectedTransitions).toEqual([]);
  });
});

describe('resolveMcpServerBin', () => {
  it('prefers openproject-mcp.js next to the orchestrator (release bundle)', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'op-bin-'));
    try {
      const bundled = path.join(dir, 'openproject-mcp.js');
      await writeFile(bundled, '');
      expect(resolveMcpServerBin(dir)).toBe(bundled);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
