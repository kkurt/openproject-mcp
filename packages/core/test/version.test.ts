import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { VERSION } from '@openproject-agent/core';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const versionOf = (dir: string): string => JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version;

describe('release version', () => {
  it('every package and VERSION match the root package.json version', () => {
    const expected = versionOf(root);
    const packages = readdirSync(join(root, 'packages'));
    expect(packages).toEqual(expect.arrayContaining(['core', 'mcp', 'orchestrator']));
    for (const name of packages) {
      expect({ name, version: versionOf(join(root, 'packages', name)) }).toEqual({ name, version: expected });
    }
    expect(VERSION).toBe(expected);
  });

  it('server.json and its npm package carry the release version', () => {
    const expected = versionOf(root);
    const server = JSON.parse(readFileSync(join(root, 'server.json'), 'utf8'));
    expect(server.version).toBe(expected);
    expect(server.packages).toEqual([expect.objectContaining({ registryType: 'npm', identifier: 'openproject-agent', version: expected })]);
  });

  it('the README install command points at the current stable release', () => {
    const expected = versionOf(root);
    const readme = readFileSync(join(root, 'README.md'), 'utf8');
    const urls = readme.match(/releases\/download\/v[^/\s]+\/openproject-agent-[^\s)]+\.tgz/g) ?? [];
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) {
      if (expected.includes('-')) expect(url).toMatch(/^releases\/download\/v(\d+\.\d+\.\d+)\/openproject-agent-\1\.tgz$/);
      else expect(url).toBe(`releases/download/v${expected}/openproject-agent-${expected}.tgz`);
    }
  });
});

describe('scripts/sync-version.mjs', () => {
  const script = join(root, 'scripts', 'sync-version.mjs');
  const serverJson = (v: string) =>
    JSON.stringify({ name: 'io.github.o/r', version: v, packages: [{ registryType: 'npm', identifier: 'r', version: v }] }, null, 2) + '\n';
  const readmeLine = (v: string) => `npm install -g https://github.com/o/r/releases/download/v${v}/openproject-agent-${v}.tgz\n`;
  let dir: string;
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** A minimal repo: root + two packages + version.ts + README + server.json, with the real script in scripts/. */
  function fixture(root: string, files: { mcp: string; core: string; code: string; readme: string; server: string }): void {
    dir = mkdtempSync(join(os.tmpdir(), 'op-sync-'));
    const write = (rel: string, content: string) => {
      mkdirSync(join(dir, rel, '..'), { recursive: true });
      writeFileSync(join(dir, rel), content);
    };
    write('package.json', JSON.stringify({ name: 'r', version: root }, null, 2));
    write('packages/core/package.json', JSON.stringify({ name: 'core', version: files.core }, null, 2));
    write('packages/mcp/package.json', JSON.stringify({ name: 'mcp', version: files.mcp }, null, 2));
    write('packages/core/src/version.ts', `export const VERSION = '${files.code}';\n`);
    write('README.md', readmeLine(files.readme));
    write('server.json', serverJson(files.server));
    mkdirSync(join(dir, 'scripts'));
    copyFileSync(script, join(dir, 'scripts', 'sync-version.mjs'));
  }
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [join(dir, 'scripts', 'sync-version.mjs'), ...args], { encoding: 'utf8' });
  const read = (rel: string) => readFileSync(join(dir, rel), 'utf8');

  it('--check passes when every file matches', () => {
    fixture('1.2.0', { mcp: '1.2.0', core: '1.2.0', code: '1.2.0', readme: '1.2.0', server: '1.2.0' });
    expect(run('--check').status).toBe(0);
  });

  it('--check fails, names each stale file and writes nothing', () => {
    fixture('1.2.0', { mcp: '1.1.0', core: '1.2.0', code: '1.1.0', readme: '1.1.0', server: '1.1.0' });
    const res = run('--check');
    expect(res.status).toBe(1);
    expect(res.stderr).toMatch(/packages[\\/]mcp[\\/]package\.json/);
    expect(res.stderr).toMatch(/version\.ts/);
    expect(res.stderr).toMatch(/README\.md/);
    expect(res.stderr).toMatch(/server\.json/);
    expect(res.stderr).not.toMatch(/packages[\\/]core[\\/]package\.json/);
    expect(JSON.parse(read('packages/mcp/package.json')).version).toBe('1.1.0');
  });

  it('syncs every file to the root version', () => {
    fixture('1.2.0', { mcp: '1.1.0', core: '1.1.0', code: '1.1.0', readme: '1.1.0', server: '1.1.0' });
    expect(run().status).toBe(0);
    expect(JSON.parse(read('packages/mcp/package.json')).version).toBe('1.2.0');
    expect(read('packages/core/src/version.ts')).toBe(`export const VERSION = '1.2.0';\n`);
    expect(read('README.md')).toBe(readmeLine('1.2.0'));
    expect(read('server.json')).toBe(serverJson('1.2.0'));
  });

  it('keeps the README on the stable install URL for a prerelease', () => {
    fixture('1.3.0-rc.1', { mcp: '1.2.0', core: '1.2.0', code: '1.2.0', readme: '1.2.0', server: '1.2.0' });
    expect(run().status).toBe(0);
    expect(JSON.parse(read('packages/mcp/package.json')).version).toBe('1.3.0-rc.1');
    expect(read('README.md')).toBe(readmeLine('1.2.0'));
    // server.json follows prereleases too (the Registry step skips them).
    expect(read('server.json')).toBe(serverJson('1.3.0-rc.1'));
    expect(run('--check').status).toBe(0);
  });
});
