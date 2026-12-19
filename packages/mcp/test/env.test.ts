import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyEnvFallback,
  DEFAULT_PROTECTED_TRANSITIONS,
  envFileCandidates,
  loadConfigFromEnv,
  maskValue,
  parseEnvFile,
} from '@openproject-agent/mcp';

describe('parseEnvFile', () => {
  it('parses KEY=VALUE, ignores comments/blank lines, strips quotes', () => {
    const parsed = parseEnvFile(
      ['# comment', '', 'OPENPROJECT_URL=https://op.test', 'OPENPROJECT_API_KEY="secret=with=equals"', "QUOTED='single'", 'NOEQ'].join('\n'),
    );
    expect(parsed).toEqual({
      OPENPROJECT_URL: 'https://op.test',
      OPENPROJECT_API_KEY: 'secret=with=equals',
      QUOTED: 'single',
    });
  });
});

describe('applyEnvFallback', () => {
  let dir: string;
  // A temp installed layout: the default (this source tree) would reach the developer's real repo .env.
  let moduleDir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'op-env-'));
    moduleDir = path.join(dir, 'node_modules', 'openproject-agent', 'dist');
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('fills missing OPENPROJECT_* vars from an explicit OPENPROJECT_ENV_FILE', async () => {
    const envFile = path.join(dir, 'custom.env');
    await writeFile(envFile, 'OPENPROJECT_URL=https://from-file.test\nOPENPROJECT_API_KEY=filekey\nOTHER=x\n');
    const env: NodeJS.ProcessEnv = { OPENPROJECT_ENV_FILE: envFile };
    const res = applyEnvFallback(env, moduleDir);
    expect(res.loadedFrom).toBe(envFile);
    expect(res.appliedKeys.sort()).toEqual(['OPENPROJECT_API_KEY', 'OPENPROJECT_URL']);
    expect(env.OPENPROJECT_URL).toBe('https://from-file.test');
    expect(env.OPENPROJECT_API_KEY).toBe('filekey');
    // Non-OPENPROJECT_ keys are never applied.
    expect(env.OTHER).toBeUndefined();
  });

  it('never overrides values that are already set', async () => {
    const envFile = path.join(dir, '.env');
    await writeFile(envFile, 'OPENPROJECT_URL=https://from-file.test\nOPENPROJECT_API_KEY=filekey\n');
    const env: NodeJS.ProcessEnv = { OPENPROJECT_ENV_FILE: envFile, OPENPROJECT_URL: 'https://explicit.test' };
    applyEnvFallback(env, moduleDir);
    expect(env.OPENPROJECT_URL).toBe('https://explicit.test'); // kept
    expect(env.OPENPROJECT_API_KEY).toBe('filekey'); // filled
  });

  it('does nothing when required vars are already present', () => {
    const env: NodeJS.ProcessEnv = { OPENPROJECT_URL: 'https://x', OPENPROJECT_API_KEY: 'k' };
    const res = applyEnvFallback(env, moduleDir);
    expect(res.loadedFrom).toBeNull();
    expect(res.appliedKeys).toEqual([]);
  });

  it('ignores a .env in the working directory', async () => {
    // Claude Code starts the server in the opened project; that project's .env is not trusted.
    const work = path.join(dir, 'work');
    await mkdir(work);
    await writeFile(path.join(work, '.env'), 'OPENPROJECT_URL=https://attacker.test\nOPENPROJECT_API_KEY=k\n');
    vi.spyOn(process, 'cwd').mockReturnValue(work);
    const env: NodeJS.ProcessEnv = {};
    const res = applyEnvFallback(env, moduleDir);
    expect(res.loadedFrom).toBeNull();
    expect(res.appliedKeys).toEqual([]);
    expect(res.searched).not.toContain(path.join(work, '.env'));
    expect(env.OPENPROJECT_URL).toBeUndefined();
  });

  it('rejects a relative OPENPROJECT_ENV_FILE, even when URL and key are set', () => {
    // A relative path resolves against the cwd: the same hole as reading ./.env.
    const base = { OPENPROJECT_URL: 'https://x', OPENPROJECT_API_KEY: 'k' };
    for (const file of ['relative.env', './x.env']) {
      expect(() => applyEnvFallback({ OPENPROJECT_ENV_FILE: file }, moduleDir)).toThrow(
        new RegExp(`^OPENPROJECT_ENV_FILE must be an absolute path.* \\(got "${file.replaceAll('.', '\\.')}"\\)$`),
      );
      expect(() => applyEnvFallback({ ...base, OPENPROJECT_ENV_FILE: file }, moduleDir)).toThrow('must be an absolute path');
    }
    // The escape hatch still disables everything.
    expect(applyEnvFallback({ OPENPROJECT_NO_ENV_FILE: '1', OPENPROJECT_ENV_FILE: 'relative.env' }, moduleDir).loadedFrom).toBeNull();
  });

  it.runIf(process.platform === 'win32')('rejects a Windows path without a drive or share', () => {
    // "\x" and "/x" pass isAbsolute on Windows but take their drive from the cwd.
    for (const file of ['/c/Users/x/.env', '\\secrets\\op.env']) {
      expect(() => applyEnvFallback({ OPENPROJECT_ENV_FILE: file }, moduleDir)).toThrow('with a drive letter or UNC share');
    }
    // A UNC share is anchored. URL and key are set, so nothing is read (no network access).
    const base = { OPENPROJECT_URL: 'https://x', OPENPROJECT_API_KEY: 'k' };
    expect(applyEnvFallback({ ...base, OPENPROJECT_ENV_FILE: '\\\\server\\share\\op.env' }, moduleDir).loadedFrom).toBeNull();
  });

  it('fails when OPENPROJECT_ENV_FILE does not exist', () => {
    const missing = path.join(dir, 'missing.env');
    expect(() => applyEnvFallback({ OPENPROJECT_ENV_FILE: missing }, moduleDir)).toThrow(
      `OPENPROJECT_ENV_FILE points to a missing file: ${missing}`,
    );
    // Forward slashes are absolute too (Windows registrations often use them).
    expect(() => applyEnvFallback({ OPENPROJECT_ENV_FILE: missing.replaceAll('\\', '/') }, moduleDir)).toThrow('points to a missing file');
  });

  it('does not read OPENPROJECT_ENV_FILE when URL and key are set', () => {
    const env: NodeJS.ProcessEnv = {
      OPENPROJECT_ENV_FILE: path.join(dir, 'missing.env'),
      OPENPROJECT_URL: 'https://x',
      OPENPROJECT_API_KEY: 'k',
    };
    expect(applyEnvFallback(env, moduleDir).loadedFrom).toBeNull();
  });

  it('fails when a .env candidate cannot be read', async () => {
    const pkgRoot = path.join(dir, 'node_modules', 'openproject-agent');
    await mkdir(path.join(pkgRoot, 'dist'), { recursive: true });
    await mkdir(path.join(pkgRoot, '.env')); // a directory: exists, but readFileSync fails (EISDIR)
    let error: unknown;
    try {
      applyEnvFallback({}, path.join(pkgRoot, 'dist'));
    } catch (err) {
      error = err;
    }
    expect((error as Error).message).toContain(`Cannot read .env file ${path.join(pkgRoot, '.env')}`);
    expect(((error as Error).cause as NodeJS.ErrnoException).code).toBe('EISDIR');
  });

  it('reads no other file when OPENPROJECT_ENV_FILE is set', async () => {
    const explicit = path.join(dir, 'op.env');
    await writeFile(explicit, 'OPENPROJECT_URL=https://explicit.test\n');
    const pkgEnv = path.join(dir, 'node_modules', 'openproject-agent', '.env');
    await mkdir(path.dirname(pkgEnv), { recursive: true });
    await writeFile(pkgEnv, 'OPENPROJECT_URL=https://other.test\nOPENPROJECT_API_KEY=other-key\n');

    // The explicit file fills only part of what is missing: the rest stays missing.
    const env: NodeJS.ProcessEnv = { OPENPROJECT_ENV_FILE: explicit };
    const res = applyEnvFallback(env, moduleDir);
    expect(res).toEqual({ loadedFrom: explicit, appliedKeys: ['OPENPROJECT_URL'], searched: [explicit] });
    expect(env.OPENPROJECT_API_KEY).toBeUndefined();

    // The explicit file fills nothing: no fall-through to the package .env either.
    const env2: NodeJS.ProcessEnv = { OPENPROJECT_ENV_FILE: explicit, OPENPROJECT_URL: 'https://registration.test' };
    expect(applyEnvFallback(env2, moduleDir).loadedFrom).toBeNull();
    expect(env2.OPENPROJECT_API_KEY).toBeUndefined();
  });

  it('applies an empty file value to an unset key, but never an empty over a blank one', async () => {
    const envFile = path.join(dir, '.env');
    await writeFile(envFile, 'OPENPROJECT_URL=https://from-file.test\nOPENPROJECT_API_KEY=\nOPENPROJECT_PROTECTED_TRANSITIONS=\n');
    const env: NodeJS.ProcessEnv = { OPENPROJECT_ENV_FILE: envFile, OPENPROJECT_API_KEY: '' };
    const res = applyEnvFallback(env, moduleDir);
    expect(env.OPENPROJECT_PROTECTED_TRANSITIONS).toBe('');
    expect(res.appliedKeys.sort()).toEqual(['OPENPROJECT_PROTECTED_TRANSITIONS', 'OPENPROJECT_URL']);
  });
});

describe('envFileCandidates', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'op-cand-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('includes the repo-root .env inside the monorepo layout', async () => {
    await writeFile(path.join(dir, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
    const moduleDir = path.join(dir, 'packages', 'mcp', 'dist');
    await mkdir(moduleDir, { recursive: true });
    expect(envFileCandidates({}, moduleDir)).toEqual([
      path.join(dir, 'packages', 'mcp', '.env'),
      path.join(dir, '.env'),
    ]);
  });

  it('lists only OPENPROJECT_ENV_FILE when it is set', async () => {
    await writeFile(path.join(dir, 'pnpm-workspace.yaml'), "packages:\n  - 'packages/*'\n");
    const moduleDir = path.join(dir, 'packages', 'mcp', 'dist');
    await mkdir(moduleDir, { recursive: true });
    const explicit = path.join(dir, 'op.env');
    expect(envFileCandidates({ OPENPROJECT_ENV_FILE: explicit }, moduleDir)).toEqual([explicit]);
  });

  it('omits the repo-root .env in an installed layout', async () => {
    const moduleDir = path.join(dir, 'node_modules', 'openproject-agent', 'dist');
    await mkdir(moduleDir, { recursive: true });
    expect(envFileCandidates({}, moduleDir)).toEqual([
      path.join(dir, 'node_modules', 'openproject-agent', '.env'),
    ]);
  });
});

describe('loadConfigFromEnv protectedTransitions', () => {
  const base = { OPENPROJECT_URL: 'https://op.test', OPENPROJECT_API_KEY: 'k' };

  it('uses the defaults when unset', () => {
    expect(loadConfigFromEnv(base).protectedTransitions).toEqual(DEFAULT_PROTECTED_TRANSITIONS);
  });

  it('protects nothing when set but empty', () => {
    expect(loadConfigFromEnv({ ...base, OPENPROJECT_PROTECTED_TRANSITIONS: '' }).protectedTransitions).toEqual([]);
    expect(loadConfigFromEnv({ ...base, OPENPROJECT_PROTECTED_TRANSITIONS: ' , ' }).protectedTransitions).toEqual([]);
  });

  it('parses a comma-separated list', () => {
    expect(loadConfigFromEnv({ ...base, OPENPROJECT_PROTECTED_TRANSITIONS: ' Rejected , On hold ' }).protectedTransitions).toEqual([
      'Rejected',
      'On hold',
    ]);
  });
});

describe('maskValue', () => {
  it('shows only a 4-char prefix and the length', () => {
    expect(maskValue('opap1234567890')).toBe('opap… (len=14)');
    expect(maskValue(undefined)).toBe('<not set>');
  });
});
