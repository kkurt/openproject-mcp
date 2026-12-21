import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import {
  AuthError,
  HttpClient,
  NetworkError,
  NotFoundError,
  RateLimitError,
  RedirectError,
  ServerError,
  UnprocessableError,
  errorFromResponse,
  parseRetryAfter,
} from '@openproject-agent/core';

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const BASE = 'https://op.test';

function makeClient(overrides: Record<string, unknown> = {}): HttpClient {
  return new HttpClient({ url: BASE, apiKey: 'secret', backoffBaseMs: 500, timeoutMs: 0, ...overrides });
}

function errBody(message: string, subErrors: string[] = []): Record<string, unknown> {
  return {
    _type: 'Error',
    errorIdentifier: 'urn:openproject-org:api:v3:errors:PropertyConstraintViolation',
    message,
    _embedded: { errors: subErrors.map((m) => ({ _type: 'Error', message: m })) },
  };
}

describe('parseRetryAfter', () => {
  it('parses seconds, dates, and rejects garbage', () => {
    expect(parseRetryAfter('5')).toBe(5000);
    expect(parseRetryAfter(null)).toBeUndefined();
    expect(parseRetryAfter('garbage')).toBeUndefined();
    const now = Date.parse('2024-01-01T00:00:00Z');
    expect(parseRetryAfter('Mon, 01 Jan 2024 00:00:10 GMT', now)).toBe(10_000);
  });
});

describe('HttpClient auth & errors', () => {
  it('sends HTTP Basic auth with the apikey username', async () => {
    let auth: string | null = null;
    server.use(
      http.get(`${BASE}/api/v3/users/me`, ({ request }) => {
        auth = request.headers.get('authorization');
        return HttpResponse.json({ id: 1, name: 'Me' });
      }),
    );
    await makeClient().get('/users/me');
    expect(auth).toBe(`Basic ${Buffer.from('apikey:secret').toString('base64')}`);
  });

  it('maps status codes to typed errors and surfaces sub-error details', async () => {
    server.use(
      http.get(`${BASE}/api/v3/a`, () => HttpResponse.json(errBody('unauthorized'), { status: 401 })),
      http.get(`${BASE}/api/v3/b`, () => HttpResponse.json(errBody('missing'), { status: 404 })),
      http.get(`${BASE}/api/v3/c`, () => HttpResponse.json(errBody('bad', ['subject is required']), { status: 422 })),
    );
    const client = makeClient();
    await expect(client.get('/a')).rejects.toBeInstanceOf(AuthError);
    await expect(client.get('/b')).rejects.toBeInstanceOf(NotFoundError);
    const err = (await client.get('/c').catch((e) => e)) as UnprocessableError;
    expect(err).toBeInstanceOf(UnprocessableError);
    expect(err.status).toBe(422);
    expect(err.details.map((d) => d.message)).toContain('subject is required');
  });
});

describe('error bodies that are not OpenProject errors', () => {
  it.each([
    ['a page with a title', '<html>\r\n<head><title>502 Bad Gateway</title></head></html>', 'HTTP 502 with a web page instead of an API answer ("502 Bad Gateway")'],
    ['a page without one', '<!DOCTYPE HTML><html><body>Oops</body></html>', 'HTTP 502 with a web page instead of an API answer ("Oops")'],
    [
      'a page with an empty title, a style and a script',
      '<html><head><title> </title><style>p > a {}</style></head><body><h1>Access\n denied</h1><SCRIPT>if (a < b) {}</SCRIPT><p>Ask IT</p></body></html>',
      'HTTP 502 with a web page instead of an API answer ("Access denied Ask IT")',
    ],
    ['a page with a long text', `<html><body>${'x'.repeat(500)}</body></html>`, `HTTP 502 with a web page instead of an API answer ("${'x'.repeat(200)}")`],
    [
      'a page with a lot of markup before its text',
      `<html><head><style>${'p{}'.repeat(10_000)}</style></head><body><img src="data:,${'A'.repeat(50_000)}"><h1>Blocked</h1></body></html>`,
      'HTTP 502 with a web page instead of an API answer ("Blocked")',
    ],
    ['a text that is cut inside an emoji', `<html>${'x'.repeat(199)}\u{1F6AB}</html>`, `HTTP 502 with a web page instead of an API answer ("${'x'.repeat(199)}")`],
    ['JSON of another service', { error: 'down' }, 'HTTP 502 without an OpenProject error message'],
    ['nothing', undefined, 'HTTP 502 without an OpenProject error message'],
    ['a page without any text', '<html><body><img src="down.png"></body></html>', 'HTTP 502 with a web page instead of an API answer'],
    ['an XHTML page', '<?xml version="1.0"?>\n<!-- proxy -->\n<!DOCTYPE html PUBLIC "x"><html><title>Down</title></html>', 'HTTP 502 with a web page instead of an API answer ("Down")'],
    ['XML that is no page', '<?xml version="1.0"?><error>Down</error>', '<?xml version="1.0"?><error>Down</error>'],
    ['plain text', 'upstream <html> unavailable', 'upstream <html> unavailable'],
  ])('%s', (_label, body, message) => {
    const err = errorFromResponse(502, body);
    expect(err).toBeInstanceOf(ServerError);
    expect(err.message).toBe(message);
    expect(err.body).toBe(body);
  });

  it('reads a large malformed page without delay', () => {
    // Each of these made a search start over at every repetition: seconds instead of milliseconds.
    const start = performance.now();
    for (const piece of ['<!--', '<?', '<title', '<script', '<']) errorFromResponse(502, '<html>' + piece.repeat(300_000 / piece.length));
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});

describe('HttpClient retry/backoff', () => {
  it('retries 429 with exponential backoff, then succeeds', async () => {
    let calls = 0;
    server.use(
      http.get(`${BASE}/api/v3/rl`, () => {
        calls += 1;
        if (calls <= 2) return HttpResponse.json(errBody('slow down'), { status: 429 });
        return HttpResponse.json({ ok: true });
      }),
    );
    const sleep = vi.fn(async (_ms: number) => {});
    const res = await makeClient({ sleep }).get('/rl');
    expect(res).toEqual({ ok: true });
    expect(calls).toBe(3);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([500, 1000]);
  });

  it('honors Retry-After and throws RateLimitError after exhausting retries', async () => {
    server.use(
      http.get(`${BASE}/api/v3/rl2`, () =>
        HttpResponse.json(errBody('slow'), { status: 429, headers: { 'Retry-After': '2' } }),
      ),
    );
    const sleep = vi.fn(async (_ms: number) => {});
    const err = (await makeClient({ sleep, maxRetries: 2 }).get('/rl2').catch((e) => e)) as RateLimitError;
    expect(err).toBeInstanceOf(RateLimitError);
    expect(err.retryAfterMs).toBe(2000);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([2000, 2000]);
  });

  it('retries 5xx then succeeds', async () => {
    let calls = 0;
    server.use(
      http.get(`${BASE}/api/v3/srv`, () => {
        calls += 1;
        if (calls === 1) return new HttpResponse('boom', { status: 503 });
        return HttpResponse.json({ ok: true });
      }),
    );
    const sleep = vi.fn(async (_ms: number) => {});
    expect(await makeClient({ sleep }).get('/srv')).toEqual({ ok: true });
    expect(calls).toBe(2);
  });

  it('retries transient network failures then throws NetworkError', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('ECONNRESET');
    });
    const sleep = vi.fn(async (_ms: number) => {});
    const client = new HttpClient({ url: BASE, apiKey: 'k', fetchImpl, sleep, maxRetries: 2, timeoutMs: 0 });
    const err = (await client.get('/x').catch((e) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it('says a request timed out, and after how long', async () => {
    // Stands in for fetch: an aborted request rejects with the signal's reason.
    const fetchImpl = vi.fn(
      (_input: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
        }),
    );
    const client = new HttpClient({ url: BASE, apiKey: 'k', fetchImpl, maxRetries: 0, timeoutMs: 50 });
    const err = (await client.get('/x').catch((e) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.message).toBe('Request timed out: no response within 0.05 s');
  });
});

describe('HttpClient.getBinaryByHref', () => {
  it('sends the API key only to the OpenProject origin', async () => {
    const seen: Record<string, string | null> = {};
    const record =
      (name: string) =>
      ({ request }: { request: Request }): Response => {
        seen[name] = request.headers.get('authorization');
        return new HttpResponse(new Uint8Array([1]));
      };
    server.use(
      http.get(`${BASE}/api/v3/attachments/1/content`, record('relative')),
      http.get(`${BASE}/api/v3/attachments/2/content`, record('absolute')),
      http.get('https://files.example/bucket/3', record('otherOrigin')),
    );
    const client = makeClient();
    await client.getBinaryByHref('/api/v3/attachments/1/content');
    await client.getBinaryByHref(`${BASE}/api/v3/attachments/2/content`);
    await client.getBinaryByHref('https://files.example/bucket/3?X-Amz-Signature=abc');
    const auth = `Basic ${Buffer.from('apikey:secret').toString('base64')}`;
    expect(seen).toEqual({ relative: auth, absolute: auth, otherOrigin: null });
  });

  it('resolves the hrefs of an OpenProject served under a sub-path', async () => {
    let hits = 0;
    server.use(
      http.get(`${BASE}/openproject/api/v3/attachments/1/content`, () => {
        hits += 1;
        return new HttpResponse(new Uint8Array([1, 2]));
      }),
    );
    const client = makeClient({ url: `${BASE}/openproject/` });
    const bin = await client.getBinaryByHref('/openproject/api/v3/attachments/1/content');
    expect(bin.data.length).toBe(2);
    expect(hits).toBe(1);
  });
});

describe('HttpClient.getByHref', () => {
  it('GETs a sub-path href through the API base without repeating the sub-path', async () => {
    let hits = 0;
    server.use(
      http.get(`${BASE}/openproject/api/v3/work_packages/schemas/6-7`, () => {
        hits += 1;
        return HttpResponse.json({ _type: 'Schema' });
      }),
    );
    const client = makeClient({ url: `${BASE}/openproject` });
    expect(await client.getByHref('/openproject/api/v3/work_packages/schemas/6-7')).toEqual({ _type: 'Schema' });
    expect(hits).toBe(1);
  });

  it('refuses an href outside the OpenProject API, without sending it', async () => {
    const fetchImpl = vi.fn(async () => new Response('{}'));
    const client = new HttpClient({ url: BASE, apiKey: 'k', fetchImpl, timeoutMs: 0 });
    await expect(client.getByHref('https://other.example/api/v3/work_packages/1')).rejects.toThrow(/Not an OpenProject API href/);
    await expect(client.getByHref('/attachments/1')).rejects.toThrow(/Not an OpenProject API href/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('HttpClient write retries', () => {
  const NOTE = /may have reached OpenProject/;

  it('does not resend a POST after a 5xx, and says the write may have been applied', async () => {
    let calls = 0;
    server.use(
      http.post(`${BASE}/api/v3/work_packages/1/activities`, () => {
        calls += 1;
        return HttpResponse.json(errBody('Bad gateway'), { status: 502 });
      }),
    );
    const sleep = vi.fn(async (_ms: number) => {});
    const err = (await makeClient({ sleep }).post('/work_packages/1/activities', {}).catch((e) => e)) as ServerError;
    expect(err).toBeInstanceOf(ServerError);
    expect(err.message).toMatch(NOTE);
    expect(calls).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('does not resend a PATCH after a network failure, and says the write may have been applied', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('ECONNRESET');
    });
    const sleep = vi.fn(async (_ms: number) => {});
    const client = new HttpClient({ url: BASE, apiKey: 'k', fetchImpl, sleep, timeoutMs: 0 });
    const err = (await client.patch('/work_packages/1', { lockVersion: 1 }).catch((e) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    // The note reads as its own sentence even when the cause has no full stop.
    expect(err.message).toMatch(/^ECONNRESET\. The request may have reached OpenProject/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('still retries a POST on 429, which OpenProject answers before doing anything', async () => {
    let calls = 0;
    server.use(
      http.post(`${BASE}/api/v3/time_entries`, () => {
        calls += 1;
        if (calls === 1) return HttpResponse.json(errBody('slow down'), { status: 429 });
        return HttpResponse.json({ ok: true });
      }),
    );
    expect(await makeClient({ sleep: async () => {} }).post('/time_entries', {})).toEqual({ ok: true });
    expect(calls).toBe(2);
  });

  it('resends a POST marked idempotent after a 5xx', async () => {
    let calls = 0;
    server.use(
      http.post(`${BASE}/api/v3/work_packages/1/form`, () => {
        calls += 1;
        if (calls === 1) return new HttpResponse('boom', { status: 503 });
        return HttpResponse.json({ ok: true });
      }),
    );
    const client = makeClient({ sleep: async () => {} });
    expect(await client.post('/work_packages/1/form', {}, { idempotent: true })).toEqual({ ok: true });
    expect(calls).toBe(2);
  });

  // Fetch failures in the shapes Node 22 and 26 produce (measured): the socket-level error is the cause.
  const fetchFailed = (cause: unknown): TypeError => new TypeError('fetch failed', { cause });
  const errno = (code: string, syscall: string): Error =>
    Object.assign(new Error(`${syscall} ${code}`), { code, syscall });
  const refused = (): Error => errno('ECONNREFUSED', 'connect');
  const undiciError = (message: string, code: string): Error => Object.assign(new Error(message), { code });

  it.each([
    ['connection refused', () => fetchFailed(refused())],
    ['DNS lookup failed', () => fetchFailed(errno('ENOTFOUND', 'getaddrinfo'))],
    ['connect timeout', () => fetchFailed(undiciError('Connect Timeout Error', 'UND_ERR_CONNECT_TIMEOUT'))],
    ['every address refused', () => fetchFailed(new AggregateError([refused(), refused()]))],
  ])('resends a write that never left this machine (%s)', async (_label, failure) => {
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      if (calls < 3) throw failure();
      return new Response('{"ok":true}');
    });
    const sleep = vi.fn(async (_ms: number) => {});
    expect(await makeClient({ fetchImpl, sleep }).post('/time_entries', {})).toEqual({ ok: true });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([500, 1000]);
  });

  it('gives up on a write that never left this machine after the retries, without the note', async () => {
    const fetchImpl = vi.fn(async () => {
      throw fetchFailed(refused());
    });
    const client = makeClient({ fetchImpl, sleep: async () => {}, maxRetries: 2 });
    const err = (await client.post('/time_entries', {}).catch((e) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.message).toBe('fetch failed (ECONNREFUSED)');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['connection reset', () => fetchFailed(errno('ECONNRESET', 'read'))],
    ['socket closed', () => fetchFailed(undiciError('other side closed', 'UND_ERR_SOCKET'))],
    ['request timed out', () => new DOMException('This operation was aborted', 'AbortError')],
    ['not every address refused', () => fetchFailed(new AggregateError([refused(), errno('ECONNRESET', 'read')]))],
  ])('does not resend a write that may have been sent (%s), and keeps the note', async (_label, failure) => {
    const fetchImpl = vi.fn(async () => {
      throw failure();
    });
    const sleep = vi.fn(async (_ms: number) => {});
    const err = (await makeClient({ fetchImpl, sleep }).post('/time_entries', {}).catch((e) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.message).toMatch(NOTE);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('stops resending a write once an attempt may have been sent', async () => {
    const failures = [fetchFailed(refused()), fetchFailed(errno('ECONNRESET', 'read'))];
    const fetchImpl = vi.fn(async () => {
      throw failures.shift() ?? new Error('sent more often than expected');
    });
    const client = makeClient({ fetchImpl, sleep: async () => {} });
    const err = (await client.post('/time_entries', {}).catch((e) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.message).toMatch(NOTE);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

describe('HttpClient redirects', () => {
  // What Node's fetch returns with redirect: 'manual' (measured): the 3xx itself, Location as sent.
  const redirect = (status: number, location?: string) =>
    vi.fn(async (_url: string, _init?: RequestInit) => {
      return new Response('moved', { status, headers: location === undefined ? {} : { location } });
    });
  const START = 'The server at OPENPROJECT_URL answered with a redirect';
  const NOT_FOLLOWED = 'redirects are not followed. Set OPENPROJECT_URL to';
  const SERVED_AT = 'the address OpenProject is served at.';

  it.each([
    ['http to https', 'http://op.test', 301, 'https://op.test/api/v3/users/me',
      `${START} (HTTP 301) to https://op.test/api/v3/users/me; ${NOT_FOLLOWED} https://op.test.`],
    ['missing sub-path', 'http://h.test', 302, 'http://h.test/op/api/v3/users/me',
      `${START} (HTTP 302) to http://h.test/op/api/v3/users/me; ${NOT_FOLLOWED} http://h.test/op.`],
    ['sub-path kept', 'http://h.test/op', 301, 'https://h.test/op/api/v3/users/me',
      `${START} (HTTP 301) to https://h.test/op/api/v3/users/me; ${NOT_FOLLOWED} https://h.test/op.`],
    ['sub-path dropped', 'http://h.test/op', 302, 'http://h.test/api/v3/users/me',
      `${START} (HTTP 302) to http://h.test/api/v3/users/me; ${NOT_FOLLOWED} http://h.test.`],
    ['relative sign-in page', 'https://op.test', 302, '/login',
      `${START} (HTTP 302) to https://op.test/login; ${NOT_FOLLOWED} ${SERVED_AT}`],
    ['sign-in page with a query', 'https://op.test', 303, 'https://sso.test/auth?state=abc#top',
      `${START} (HTTP 303) to https://sso.test/auth; ${NOT_FOLLOWED} ${SERVED_AT}`],
    ['no Location', 'https://op.test', 302, undefined, `${START} (HTTP 302); ${NOT_FOLLOWED} ${SERVED_AT}`],
    ['unparsable Location', 'https://op.test', 307, 'http://[', `${START} (HTTP 307); ${NOT_FOLLOWED} ${SERVED_AT}`],
  ])('refuses a redirect (%s) and says which URL to set', async (_label, url, status, location, message) => {
    const fetchImpl = redirect(status, location);
    const client = new HttpClient({ url, apiKey: 'k', fetchImpl, sleep: async () => {}, timeoutMs: 0 });
    const err = (await client.get('/users/me').catch((e) => e)) as RedirectError;
    expect(err).toBeInstanceOf(RedirectError);
    expect(err.status).toBe(status);
    expect(err.message).toBe(message);
  });

  it('derives the URL to set from the path when the request has a query', async () => {
    const fetchImpl = redirect(301, 'https://op.test/api/v3/projects?pageSize=200');
    const client = new HttpClient({ url: 'http://op.test', apiKey: 'k', fetchImpl, timeoutMs: 0 });
    const err = (await client.get('/projects', { query: { pageSize: 200 } }).catch((e) => e)) as RedirectError;
    expect(err.message).toBe(`${START} (HTTP 301) to https://op.test/api/v3/projects; ${NOT_FOLLOWED} https://op.test.`);
  });

  it('asks fetch not to follow redirects', async () => {
    const fetchImpl = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{}'));
    await makeClient({ fetchImpl }).post('/time_entries', {});
    expect(fetchImpl.mock.calls[0]?.[1]?.redirect).toBe('manual');
  });

  it('does not retry a redirect, and a write gets no "may have reached" note', async () => {
    const fetchImpl = redirect(302, 'https://op.test/elsewhere');
    const sleep = vi.fn(async (_ms: number) => {});
    const client = makeClient({ fetchImpl, sleep });
    const read = await client.get('/users/me').catch((e) => e);
    const write = (await client.post('/time_entries', {}).catch((e) => e)) as RedirectError;
    expect(read).toBeInstanceOf(RedirectError);
    expect(write).toBeInstanceOf(RedirectError);
    expect(write.message).not.toMatch(/may have reached/);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(sleep).not.toHaveBeenCalled();
  });
});
