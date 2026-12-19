/**
 * Minimal .env loading for the MCP server binary.
 *
 * Why: MCP clients silently swallow a server's startup crash, so a registration
 * that forgets OPENPROJECT_API_KEY surfaces only as "Failed to connect". Falling
 * back to a .env file (as the orchestrator already does) makes such registrations
 * work, and means agents never need to read the .env themselves.
 *
 * When $OPENPROJECT_ENV_FILE is set, it is the ONLY file read. Otherwise the search
 * order (the first file that fills a missing var wins) is <package root>/.env, then
 * <repo root>/.env (only when running from the monorepo checkout). Existing env vars
 * are NEVER overridden.
 *
 * The working directory is deliberately NOT searched: MCP clients start the server
 * in whatever project is open, so a cloned repo's .env could point the API key at
 * another host or swap in a different server, without any approval prompt.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Parse simple KEY=VALUE lines; ignores comments/blank lines; strips matching quotes. */
export function parseEnvFile(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key) out[key] = value;
  }
  return out;
}

/** Absolute and, on Windows, rooted at a drive or UNC share: "\x" or "/x" takes the cwd's drive. */
function isAnchoredPath(p: string): boolean {
  if (process.platform !== 'win32') return isAbsolute(p);
  return win32.isAbsolute(p) && win32.parse(p).root.length > 1;
}

/**
 * Candidate .env locations for this binary, most specific first: just
 * OPENPROJECT_ENV_FILE when it is set, else the package and (source checkout) repo .env.
 * `moduleDir` is <pkg>/dist (built or release bundle) or <pkg>/src (tests).
 * Throws when OPENPROJECT_ENV_FILE is not an absolute path.
 */
export function envFileCandidates(
  env: NodeJS.ProcessEnv = process.env,
  moduleDir: string = dirname(fileURLToPath(import.meta.url)),
): string[] {
  const explicit = env.OPENPROJECT_ENV_FILE;
  if (explicit) {
    // A relative path would resolve against the cwd: the open project (see the header).
    if (!isAnchoredPath(explicit)) {
      const how = process.platform === 'win32' ? ' with a drive letter or UNC share' : '';
      throw new Error(`OPENPROJECT_ENV_FILE must be an absolute path${how} (got "${explicit}")`);
    }
    // The file the user chose is the only source: no fall-through to another .env.
    return [resolve(explicit)];
  }
  const pkgRoot = resolve(moduleDir, '..');
  const candidates = [join(pkgRoot, '.env')];
  // A release install has no repo root; two levels up would be e.g. the global npm prefix.
  const repoRoot = resolve(pkgRoot, '..', '..');
  if (existsSync(join(repoRoot, 'pnpm-workspace.yaml'))) candidates.push(join(repoRoot, '.env'));
  return candidates;
}

export interface EnvFallbackResult {
  /** Path of the .env that was applied, or null when none was needed/found. */
  loadedFrom: string | null;
  /** Keys that were actually filled in from the file. */
  appliedKeys: string[];
  /** All candidate paths that were considered (for doctor/diagnostics). */
  searched: string[];
}

const REQUIRED = ['OPENPROJECT_URL', 'OPENPROJECT_API_KEY'] as const;

/**
 * Read one candidate. A missing implicit candidate returns null; a missing
 * OPENPROJECT_ENV_FILE or any other read failure throws, so a broken setup never
 * silently falls through to a different file.
 */
function readCandidate(path: string, explicit: boolean): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      if (!explicit) return null;
      throw new Error(`OPENPROJECT_ENV_FILE points to a missing file: ${path}`, { cause: err });
    }
    throw new Error(`Cannot read .env file ${path}: ${(err as Error).message}`, { cause: err });
  }
}

/**
 * If any required variable is missing, load the first existing .env candidate and
 * fill ONLY the missing OPENPROJECT_* variables (never overrides existing values).
 * Throws when OPENPROJECT_ENV_FILE is relative, or (when a file is needed) missing,
 * or when a candidate exists but cannot be read.
 */
export function applyEnvFallback(env: NodeJS.ProcessEnv = process.env, moduleDir?: string): EnvFallbackResult {
  // Escape hatch: disable file lookup entirely (deterministic deployments, tests).
  if (env.OPENPROJECT_NO_ENV_FILE && env.OPENPROJECT_NO_ENV_FILE !== '0') {
    return { loadedFrom: null, appliedKeys: [], searched: [] };
  }
  const searched = envFileCandidates(env, moduleDir);
  const missingRequired = REQUIRED.filter((k) => !env[k]?.trim());
  if (missingRequired.length === 0) return { loadedFrom: null, appliedKeys: [], searched };

  const explicit = Boolean(env.OPENPROJECT_ENV_FILE); // then `searched` holds only that file
  for (const candidate of searched) {
    const content = readCandidate(candidate, explicit);
    if (content === null) continue;
    const parsed = parseEnvFile(content);
    const appliedKeys: string[] = [];
    for (const [key, value] of Object.entries(parsed)) {
      // An empty file value still fills an unset key (OPENPROJECT_PROTECTED_TRANSITIONS= protects nothing).
      if (key.startsWith('OPENPROJECT_') && !env[key]?.trim() && (value || env[key] === undefined)) {
        env[key] = value;
        appliedKeys.push(key);
      }
    }
    if (appliedKeys.length > 0) return { loadedFrom: candidate, appliedKeys, searched };
  }
  return { loadedFrom: null, appliedKeys: [], searched };
}

/** Mask a secret for logs: first 4 chars + length. Never prints the full value. */
export function maskValue(value: string | undefined): string {
  if (!value) return '<not set>';
  return `${value.slice(0, 4)}… (len=${value.length})`;
}
