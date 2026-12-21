/**
 * HttpClient against local servers and Node's own fetch. No msw here: it replaces fetch in the files
 * that use it, and these tests pin what the real fetch does (redirects, socket error shapes).
 */
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { AuthError, HttpClient, NetworkError, RedirectError } from '@openproject-agent/core';

interface Seen {
  method: string;
  url: string;
  auth: string | null;
}

const servers: http.Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  }
});

/** A server on 127.0.0.1 that records every request once its body has arrived, then runs `handler`. */
async function serve(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization ?? null });
      handler(req, res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

/** A port on 127.0.0.1 that nothing listens on (it was free a moment ago). */
async function closedPort(): Promise<number> {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve, reject) => probe.close((err) => (err ? reject(err) : resolve())));
  return port;
}

const json = (res: http.ServerResponse, body: string): void => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(body);
};

describe('HttpClient network failures (real fetch)', () => {
  it('resends a write whose connect is refused, and names the cause', async () => {
    let calls = 0;
    const fetchImpl = (input: string, init?: RequestInit): Promise<Response> => {
      calls += 1;
      return fetch(input, init);
    };
    const url = `http://127.0.0.1:${await closedPort()}`;
    const client = new HttpClient({ url, apiKey: 'k', fetchImpl, sleep: async () => {}, maxRetries: 2, timeoutMs: 0 });
    const err = (await client.post('/time_entries', {}).catch((e) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.message).toBe('fetch failed (ECONNREFUSED)');
    expect(calls).toBe(3);
  });

  it('does not resend a write the server dropped after reading it', async () => {
    const op = await serve((req) => req.socket.destroy());
    const client = new HttpClient({ url: op.url, apiKey: 'k', sleep: async () => {}, timeoutMs: 0 });
    const err = (await client.post('/time_entries', {}).catch((e) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.message).toMatch(/^fetch failed \(UND_ERR_SOCKET\)\. The request may have reached OpenProject/);
    expect(op.seen).toHaveLength(1);
  });

  it('says a write timed out, and does not resend it', async () => {
    const op = await serve(() => {}); // reads the request, never answers
    const client = new HttpClient({ url: op.url, apiKey: 'k', sleep: async () => {}, maxRetries: 2, timeoutMs: 200 });
    const err = (await client.post('/time_entries', {}).catch((e) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.message).toMatch(
      /^Request timed out: no response within 0\.2 s\. The request may have reached OpenProject/,
    );
    expect(op.seen).toHaveLength(1);
  });

  /** Sends headers and the start of a body, then nothing more. */
  const stall =
    (status: number) =>
    (_req: http.IncomingMessage, res: http.ServerResponse): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.write('{"_type":');
    };

  it('resends a read whose response stops arriving, and says so', async () => {
    const op = await serve(stall(200));
    const client = new HttpClient({ url: op.url, apiKey: 'k', sleep: async () => {}, maxRetries: 1, timeoutMs: 200 });
    const err = (await client.get('/users/me').catch((e) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.message).toBe('Request timed out: the response stopped arriving for 0.2 s');
    expect(op.seen).toHaveLength(2);
  });

  it('times out a compressed response that stops arriving', async () => {
    const op = await serve((_req, res) => {
      const body = gzipSync(JSON.stringify({ text: 'x'.repeat(1000) }));
      res.writeHead(200, { 'content-type': 'application/json', 'content-encoding': 'gzip' });
      res.write(body.subarray(0, body.length - 10));
    });
    const client = new HttpClient({ url: op.url, apiKey: 'k', maxRetries: 0, timeoutMs: 200 });
    const err = (await client.get('/users/me').catch((e) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.message).toBe('Request timed out: the response stopped arriving for 0.2 s');
  });

  it('does not resend a write whose response stops arriving', async () => {
    const op = await serve(stall(201));
    const client = new HttpClient({ url: op.url, apiKey: 'k', sleep: async () => {}, maxRetries: 2, timeoutMs: 200 });
    const err = (await client.post('/time_entries', {}).catch((e) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.message).toMatch(/stopped arriving for 0\.2 s\. The request may have reached OpenProject/);
    expect(op.seen).toHaveLength(1);
  });

  it('keeps the status of an error response that stops arriving', async () => {
    const op = await serve(stall(403));
    const err = await new HttpClient({ url: op.url, apiKey: 'k', timeoutMs: 200 }).get('/users/me').catch((e) => e);
    expect(err).toBeInstanceOf(AuthError);
    expect((err as AuthError).message).toBe(
      'The response body could not be read: Request timed out: the response stopped arriving for 0.2 s',
    );
  });

  it('stops an attachment download that stops arriving', async () => {
    const op = await serve(stall(200));
    const err = (await new HttpClient({ url: op.url, apiKey: 'k', timeoutMs: 200 })
      .getBinaryByHref('/api/v3/attachments/1/content')
      .catch((e) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.message).toBe('Request timed out: the response stopped arriving for 0.2 s');
  });

  it('does not cut a slow download that keeps arriving for longer than the timeout', async () => {
    const op = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      let sent = 0;
      const timer = setInterval(() => {
        res.write('x');
        if (++sent === 12) {
          clearInterval(timer);
          res.end();
        }
      }, 100);
    });
    const { data } = await new HttpClient({ url: op.url, apiKey: 'k', timeoutMs: 600 }).getBinaryByHref(
      '/api/v3/attachments/1/content',
    );
    expect(data.toString()).toBe('x'.repeat(12));
  });

  it('resends a read whose response breaks off part-way', async () => {
    const op = await serve((req, res) => {
      if (op.seen.length > 1) return json(res, '{"ok":true}');
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '100' });
      res.write('{"ok"', () => req.socket.destroy());
    });
    const client = new HttpClient({ url: op.url, apiKey: 'k', sleep: async () => {}, timeoutMs: 0 });
    expect(await client.get('/users/me')).toEqual({ ok: true });
  });

  it('names the cause when an attachment download cannot connect', async () => {
    const url = `http://127.0.0.1:${await closedPort()}`;
    const err = (await new HttpClient({ url, apiKey: 'k', timeoutMs: 0 })
      .getBinaryByHref('/api/v3/attachments/1/content')
      .catch((e) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.message).toBe('fetch failed (ECONNREFUSED)');
  });

  it('names the cause when an attachment download breaks off part-way', async () => {
    const op = await serve((req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': '100' });
      res.write('0123456789', () => req.socket.destroy());
    });
    const err = (await new HttpClient({ url: op.url, apiKey: 'k', timeoutMs: 0 })
      .getBinaryByHref('/api/v3/attachments/1/content')
      .catch((e) => e)) as NetworkError;
    expect(err).toBeInstanceOf(NetworkError);
    expect(err.message).toBe('terminated (UND_ERR_SOCKET)');
  });
});

describe('HttpClient redirects (real fetch)', () => {
  it('refuses to follow a redirect for a write, so the comment is not turned into a read', async () => {
    const op = await serve((req, res) => {
      if (req.url === '/landed') return json(res, '{"_type":"Collection"}');
      res.writeHead(302, { location: '/landed' });
      res.end('moved');
    });
    const client = new HttpClient({ url: op.url, apiKey: 'k', timeoutMs: 0 });
    const err = await client.post('/work_packages/1/activities', { comment: { raw: 'x' } }).catch((e) => e);
    expect(err).toBeInstanceOf(RedirectError);
    expect(op.seen.map((s) => `${s.method} ${s.url}`)).toEqual(['POST /api/v3/work_packages/1/activities']);
  });

  it('refuses to follow a redirect for a read, and suggests the base URL it points to', async () => {
    const target = await serve((_req, res) => json(res, '{}'));
    const op = await serve((req, res) => {
      res.writeHead(301, { location: `${target.url}${req.url}` });
      res.end();
    });
    const err = (await new HttpClient({ url: op.url, apiKey: 'k', timeoutMs: 0 })
      .get('/users/me')
      .catch((e) => e)) as RedirectError;
    expect(err).toBeInstanceOf(RedirectError);
    expect(err.message).toContain(`Set OPENPROJECT_URL to ${target.url}.`);
    expect(target.seen).toEqual([]);
  });

  it('still follows a redirect when downloading an attachment, without the key on another origin', async () => {
    const storage = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('file');
    });
    const op = await serve((_req, res) => {
      res.writeHead(302, { location: `${storage.url}/bucket/1` });
      res.end();
    });
    const { data } = await new HttpClient({ url: op.url, apiKey: 'k', timeoutMs: 0 }).getBinaryByHref(
      '/api/v3/attachments/1/content',
    );
    expect(data.toString()).toBe('file');
    expect(op.seen[0]?.auth).toMatch(/^Basic /);
    expect(storage.seen).toEqual([{ method: 'GET', url: '/bucket/1', auth: null }]);
  });
});
