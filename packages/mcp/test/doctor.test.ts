import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { runDoctor } from '@openproject-agent/mcp';

function harness(env: NodeJS.ProcessEnv, clientOverrides: Record<string, unknown> = {}) {
  const lines: string[] = [];
  const client = {
    getCurrentUser: vi.fn(async () => ({ id: 9, name: 'Kürşat', login: 'k', email: null })),
    listProjects: vi.fn(async () => [
      { id: 6, identifier: 'testproject', name: 'Test', active: true, description: null, url: 'u' },
    ]),
    ...clientOverrides,
  };
  return {
    lines,
    client,
    io: {
      log: (l: string) => lines.push(l),
      env,
      clientFactory: () => client as never,
    },
  };
}

/** Runs the doctor with the real client against a local server that gives this answer to every request. */
async function doctorAgainst(status: number, type: string, body: string) {
  const server = http.createServer((_req, res) => {
    res.writeHead(status, { 'content-type': type });
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const lines: string[] = [];
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const env = { OPENPROJECT_URL: url, OPENPROJECT_API_KEY: 'k', OPENPROJECT_NO_ENV_FILE: '1' };
    const code = await runDoctor({ log: (l) => lines.push(l), env });
    return { code, out: lines.join('\n') };
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

describe('runDoctor', () => {
  it('fails fast with a hint when the API key is missing, and never prints secrets', async () => {
    // OPENPROJECT_NO_ENV_FILE isolates the test from the developer's real .env.
    const { io, lines } = harness({ OPENPROJECT_URL: 'https://op.test', OPENPROJECT_NO_ENV_FILE: '1' });
    const code = await runDoctor(io);
    expect(code).toBe(1);
    const out = lines.join('\n');
    expect(out).toContain('OPENPROJECT_API_KEY is missing');
    expect(out).toContain('➜ Fix:');
    expect(out).toContain('.env search order:');
  });

  it('reports a bad OPENPROJECT_ENV_FILE as a failed check', async () => {
    const { io, lines, client } = harness({ OPENPROJECT_ENV_FILE: 'relative.env' });
    const code = await runDoctor(io);
    expect(code).toBe(1);
    const out = lines.join('\n');
    expect(out).toContain('✗ .env lookup failed: OPENPROJECT_ENV_FILE must be an absolute path');
    expect(out).toContain('➜ Fix:');
    expect(client.getCurrentUser).not.toHaveBeenCalled();
  });

  it('passes when auth and project listing succeed, masking the key', async () => {
    const { io, lines } = harness({ OPENPROJECT_URL: 'https://op.test', OPENPROJECT_API_KEY: 'opapSECRETSECRET' });
    const code = await runDoctor(io);
    expect(code).toBe(0);
    const out = lines.join('\n');
    expect(out).toContain('auth OK — logged in as: Kürşat');
    expect(out).toContain('1 project(s) visible: testproject');
    expect(out).toContain('opap… (len=16)');
    expect(out).not.toContain('opapSECRETSECRET');
    expect(out).toContain('Start a NEW Claude Code session');
  });

  it('distinguishes unset protected transitions (defaults) from an empty value (none)', async () => {
    const base = { OPENPROJECT_URL: 'https://op.test', OPENPROJECT_API_KEY: 'k' };
    const unset = harness(base);
    await runDoctor(unset.io);
    expect(unset.lines.join('\n')).toContain('<not set> (default: Closed,Rejected)');
    const empty = harness({ ...base, OPENPROJECT_PROTECTED_TRANSITIONS: '' });
    await runDoctor(empty.io);
    expect(empty.lines.join('\n')).toContain('<empty> (no protected transitions)');
  });

  it('returns 2 with a rotate hint when OpenProject rejects the key', async () => {
    // What OpenProject answers to a wrong key (lib/api/root.rb).
    const body = {
      _type: 'Error',
      errorIdentifier: 'urn:openproject-org:api:v3:errors:Unauthenticated',
      message: 'You did not provide the correct credentials.',
    };
    const { code, out } = await doctorAgainst(401, 'application/hal+json; charset=utf-8', JSON.stringify(body));
    expect(code).toBe(2);
    expect(out).toContain('✗ auth FAILED: You did not provide the correct credentials.');
    expect(out).toContain('the API key is wrong or revoked');
  });

  it.each([
    ['a login page', 401, 'text/html', '<html><head><title>Sign in</title></head></html>', 'HTTP 401 with a web page instead of an API answer ("Sign in")'],
    ['plain text', 403, 'text/plain', 'Forbidden', 'Forbidden'],
    ['JSON of its own', 403, 'application/json', '{"error":"blocked"}', 'HTTP 403 without an OpenProject error message'],
    ['no text at all', 401, 'text/plain', '', 'HTTP 401 without an OpenProject error message'],
  ])('does not blame the key when a proxy answers 401/403 with %s', async (_label, status, type, body, message) => {
    const { code, out } = await doctorAgainst(status, type, body);
    expect(code).toBe(2);
    expect(out).toContain(`✗ connection FAILED: ${message}\n`);
    expect(out).toContain(`the HTTP ${status} does not look like an answer of the OpenProject API`);
    expect(out.match(/➜ Fix:/g)).toHaveLength(1);
    expect(out).not.toContain('auth FAILED');
  });

  it('reports a redirect as a connection failure and says where to change the URL', async () => {
    const { RedirectError } = await import('@openproject-agent/core');
    const message =
      'The server at OPENPROJECT_URL answered with a redirect (HTTP 301) to https://op.test/api/v3/users/me; ' +
      'redirects are not followed. Set OPENPROJECT_URL to https://op.test.';
    const { io, lines } = harness(
      { OPENPROJECT_URL: 'http://op.test', OPENPROJECT_API_KEY: 'k' },
      { getCurrentUser: vi.fn(async () => { throw new RedirectError(message, 301); }) },
    );
    const code = await runDoctor(io);
    expect(code).toBe(2);
    const out = lines.join('\n');
    expect(out).toContain(`✗ connection FAILED: ${message}`);
    expect(out).toContain('change OPENPROJECT_URL as the message above says');
    expect(out).not.toContain('auth FAILED');
    expect(out).not.toContain('VPN');
  });

  it.each([
    ['a network failure', async () => new (await import('@openproject-agent/core')).NetworkError('fetch failed (ECONNREFUSED)', 0), 'VPN/proxy'],
    ['a 404', async () => new (await import('@openproject-agent/core')).NotFoundError('Not found', 404), 'not the OpenProject API'],
    ['a page that is not JSON', async () => new SyntaxError('Unexpected token <'), 'not the OpenProject API'],
    ['a 500', async () => new (await import('@openproject-agent/core')).ServerError('Internal error', 500), 'OpenProject (or a proxy in front of it) is failing'],
    ['a 429', async () => new (await import('@openproject-agent/core')).RateLimitError('Too many requests', 429), 'limiting requests'],
    // OpenProject answers 400 to a host name it is not configured with, nginx to http:// on an https port.
    ['a 400', async () => new (await import('@openproject-agent/core')).OpenProjectError('Invalid host_name configuration', 400), 'the scheme (http or https) and the host name'],
  ])('reports %s as a connection failure with a hint for that cause', async (_label, makeError, expected) => {
    const error = await makeError();
    const { io, lines } = harness(
      { OPENPROJECT_URL: 'https://op.test', OPENPROJECT_API_KEY: 'k' },
      { getCurrentUser: vi.fn(async () => { throw error; }) },
    );
    const code = await runDoctor(io);
    expect(code).toBe(2);
    const out = lines.join('\n');
    expect(out).toContain(`✗ connection FAILED: ${error.message}`);
    expect(out).toContain(expected);
    expect(out.match(/➜ Fix:/g)).toHaveLength(1);
    expect(out).not.toContain('auth FAILED');
  });

  it.each([
    ['JSON from another service', 200, 'application/json', '{"status":"ok"}', 'did not return an OpenProject user'],
    ['an empty answer', 200, 'text/plain', '', 'did not return an OpenProject user'],
    [
      'an HTML 404 page',
      404,
      'text/html',
      '<!DOCTYPE html>\n<html><head>\n<title>\n  Page not\n found </title></head><body><p>nothing here</p></body></html>',
      'connection FAILED: HTTP 404 with a web page instead of an API answer ("Page not found")',
    ],
  ])('does not take %s for OpenProject', async (_label, status, type, body, expected) => {
    const { code, out } = await doctorAgainst(status, type, body);
    expect(code).toBe(2);
    expect(out).toContain(expected);
    expect(out).toContain('not the OpenProject API');
    expect(out).not.toContain('nothing here');
    expect(out).not.toContain('auth OK');
  });

  it.each([
    ['a 403', async () => new (await import('@openproject-agent/core')).AuthError('Forbidden', 403, { body: { _type: 'Error' } }), 'permissions'],
    ['a 403 page', async () => new (await import('@openproject-agent/core')).AuthError('Blocked', 403, { body: '<html>' }), 'the HTTP 403 does not look like'],
    ['a 502', async () => new (await import('@openproject-agent/core')).ServerError('Bad gateway', 502), 'is failing'],
  ])('hints at the cause when listing projects fails with %s', async (_label, makeError, expected) => {
    const error = await makeError();
    const { io, lines } = harness(
      { OPENPROJECT_URL: 'https://op.test', OPENPROJECT_API_KEY: 'k' },
      { listProjects: vi.fn(async () => { throw error; }) },
    );
    expect(await runDoctor(io)).toBe(2);
    const out = lines.join('\n');
    expect(out).toContain(`✗ project listing FAILED: ${error.message}`);
    expect(out).toContain(expected);
    expect(out.match(/➜ Fix:/g)).toHaveLength(1);
  });
});
