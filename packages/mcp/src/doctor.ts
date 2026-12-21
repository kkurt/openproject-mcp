/**
 * `openproject-mcp --doctor` — standalone self-test so "Failed to connect" is
 * diagnosable without reading source code. Prints (to stderr-safe stdout, since
 * doctor mode never speaks MCP): env status (masked), .env search results, and
 * a live API round-trip. Exits non-zero with a one-line fix hint on failure.
 */
import {
  AuthError,
  NotFoundError,
  NotOpenProjectError,
  OpenProjectClient,
  OpenProjectError,
  RateLimitError,
  RedirectError,
  ServerError,
} from '@openproject-agent/core';
import { applyEnvFallback, maskValue, type EnvFallbackResult } from './env.js';
import { DEFAULT_PROTECTED_TRANSITIONS, DEFAULT_START_STATUS } from './config.js';

export interface DoctorIO {
  log: (line: string) => void;
  env: NodeJS.ProcessEnv;
  /** Injectable for tests. */
  clientFactory?: (url: string, apiKey: string) => Pick<OpenProjectClient, 'getCurrentUser' | 'listProjects'>;
}

function hint(line: string): string {
  return `  ➜ Fix: ${line}`;
}

/** The fix for a failure that is not about the key or its permissions. */
function connectionHint(err: unknown): string {
  if (err instanceof RedirectError) {
    return hint('change OPENPROJECT_URL as the message above says, in the registration env or a .env file listed above.');
  }
  // A 404 on the API, a page instead of JSON, or no OpenProject user: something else answers there.
  if (err instanceof NotFoundError || err instanceof SyntaxError || err instanceof NotOpenProjectError) {
    return hint(
      'a server answers at OPENPROJECT_URL, but not the OpenProject API. Check the address, including the sub-path if OpenProject is served under one (e.g. https://example.com/openproject).',
    );
  }
  if (err instanceof ServerError) {
    return hint('the URL is reachable, but OpenProject (or a proxy in front of it) is failing. Try again later or check the OpenProject server logs.');
  }
  if (err instanceof RateLimitError) {
    return hint('the URL is reachable, but the server is limiting requests (HTTP 429). Wait a moment and try again.');
  }
  // A 401/403 that isKeyRejected() did not recognise.
  if (err instanceof AuthError) {
    return hint(
      `the HTTP ${err.status} does not look like an answer of the OpenProject API, but of something in front of it (a proxy, a firewall or a login page). Make sure requests from this machine to /api/v3 get through it, and check the address in OPENPROJECT_URL. If it replaces OpenProject's error messages with its own, the API key may still be wrong.`,
    );
  }
  // Mostly a 400: OpenProject refuses a host name it is not configured with, a web server http:// on an https port.
  if (err instanceof OpenProjectError && err.status > 0) {
    return hint(
      `a server answered HTTP ${err.status}. Check the scheme (http or https) and the host name in OPENPROJECT_URL: it must be the one OpenProject is configured with. Otherwise check the OpenProject (or proxy) logs.`,
    );
  }
  return hint('check the URL is reachable from this machine (VPN/proxy?) and uses the correct scheme/host.');
}

/** OpenProject itself judged the key or its permissions: its 401/403 is always a JSON object of `_type` "Error". */
function isKeyRejected(err: unknown): boolean {
  return err instanceof AuthError && (err.body as { _type?: unknown } | null | undefined)?._type === 'Error';
}

export async function runDoctor(io: DoctorIO): Promise<number> {
  const { log, env } = io;
  log('openproject-mcp doctor');
  log('======================');

  // 1. env + .env fallback
  let fallback: EnvFallbackResult;
  try {
    fallback = applyEnvFallback(env);
  } catch (err) {
    log('');
    log(`✗ .env lookup failed: ${(err as Error).message}`);
    log(hint('point OPENPROJECT_ENV_FILE at an absolute path of a readable .env file (or unset it), and fix or remove any .env file named above.'));
    return 1;
  }
  log('');
  log('.env search order:');
  for (const p of fallback.searched) log(`  - ${p}${fallback.loadedFrom === p ? '   <-- loaded' : ''}`);
  if (fallback.appliedKeys.length) log(`Applied from .env: ${fallback.appliedKeys.join(', ')}`);

  const url = env.OPENPROJECT_URL?.trim();
  const apiKey = env.OPENPROJECT_API_KEY?.trim();
  log('');
  log(`OPENPROJECT_URL                   = ${url ?? '<not set>'}`);
  log(`OPENPROJECT_API_KEY               = ${maskValue(apiKey)}`);
  log(`OPENPROJECT_READONLY              = ${env.OPENPROJECT_READONLY ?? '<not set> (writes enabled)'}`);
  const protectedRaw = env.OPENPROJECT_PROTECTED_TRANSITIONS;
  log(
    `OPENPROJECT_PROTECTED_TRANSITIONS = ${
      protectedRaw === undefined
        ? `<not set> (default: ${DEFAULT_PROTECTED_TRANSITIONS.join(',')})`
        : protectedRaw.trim() || '<empty> (no protected transitions)'
    }`,
  );
  log(`OPENPROJECT_START_STATUS          = ${env.OPENPROJECT_START_STATUS ?? `<not set> (default: ${DEFAULT_START_STATUS})`}`);

  if (!url) {
    log('');
    log('✗ OPENPROJECT_URL is missing.');
    log(hint('set OPENPROJECT_URL (e.g. https://openproject.example.com) in the registration env or a .env file listed above.'));
    return 1;
  }
  if (!apiKey) {
    log('');
    log('✗ OPENPROJECT_API_KEY is missing.');
    log(hint('set OPENPROJECT_API_KEY (OpenProject -> My account -> Access tokens -> API) in the registration env or a .env file listed above.'));
    return 1;
  }

  // 2. live round-trip
  log('');
  log(`Connecting to ${url} ...`);
  const client = (io.clientFactory ?? ((u, k) => new OpenProjectClient({ url: u, apiKey: k })))(url, apiKey);
  try {
    const me = await client.getCurrentUser();
    log(`✓ auth OK — logged in as: ${me.name} (id ${me.id})`);
  } catch (err) {
    // Only OpenProject's own 401/403 says anything about the key; anything else failed before the key was judged.
    const authFailed = isKeyRejected(err);
    log(`✗ ${authFailed ? 'auth' : 'connection'} FAILED: ${(err as Error).message}`);
    log(
      authFailed
        ? hint('the API key is wrong or revoked. Generate a new one: OpenProject -> My account -> Access tokens.')
        : connectionHint(err),
    );
    return 2;
  }
  try {
    const projects = await client.listProjects();
    log(`✓ API OK — ${projects.length} project(s) visible: ${projects.slice(0, 5).map((p) => p.identifier).join(', ')}${projects.length > 5 ? ', …' : ''}`);
  } catch (err) {
    log(`✗ project listing FAILED: ${(err as Error).message}`);
    log(
      isKeyRejected(err)
        ? hint('the key authenticates but cannot list projects — check the account’s permissions in OpenProject.')
        : connectionHint(err),
    );
    return 2;
  }

  log('');
  log('All checks passed. If Claude Code still shows "Failed to connect":');
  log('  1. Make sure you registered with the SAME env you just tested.');
  log('  2. Start a NEW Claude Code session — MCP tools load at session start.');
  log('  3. Run `claude mcp list` INSIDE the target project directory.');
  return 0;
}
