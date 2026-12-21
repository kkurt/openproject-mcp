/**
 * HttpClient against local servers and Node's own fetch. No msw here: it replaces fetch in the files
 * that use it, and these tests pin what the real fetch does (redirects, socket error shapes).
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpClient, RedirectError } from '@openproject-agent/core';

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

const json = (res: http.ServerResponse, body: string): void => {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(body);
};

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
