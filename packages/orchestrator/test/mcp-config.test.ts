import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadConfigFromEnv } from '@openproject-agent/mcp';
import { buildMcpConfig, resolveMcpServerBin, runMcpServer } from '@openproject-agent/orchestrator';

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

describe('runMcpServer', () => {
  const start = (args: string[]) => {
    const child = new EventEmitter();
    const spawn = vi.fn((_command: string, _args: string[], _options: { stdio: 'inherit' }) => child);
    const done = runMcpServer(args, { spawn, serverPath: '/pkg/dist/openproject-mcp.js', nodePath: '/usr/bin/node' });
    return { child, spawn, done };
  };

  it("runs the server with the arguments on this process's stdio and resolves its exit code", async () => {
    const { child, spawn, done } = start(['--doctor']);
    child.emit('exit', 3, null);
    await expect(done).resolves.toBe(3);
    expect(spawn).toHaveBeenCalledWith('/usr/bin/node', ['/pkg/dist/openproject-mcp.js', '--doctor'], { stdio: 'inherit' });
  });

  it('resolves 1 when a signal ends the server', async () => {
    const { child, done } = start([]);
    child.emit('exit', null, 'SIGTERM');
    await expect(done).resolves.toBe(1);
  });

  it('rejects when the server cannot be started', async () => {
    const { child, done } = start([]);
    child.emit('error', new Error('spawn EACCES'));
    await expect(done).rejects.toThrow('spawn EACCES');
  });
});
