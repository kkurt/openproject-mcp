/**
 * Low-level HTTP transport for the OpenProject API v3.
 *
 * Responsibilities:
 *  - Basic auth (`apikey:<key>`) and base URL (`${url}/api/v3`).
 *  - Typed errors for every non-2xx response (see ./errors).
 *  - Exponential-backoff retry, honoring `Retry-After`: 429 for every request;
 *    5xx and network errors only for idempotent requests (GET, or `idempotent: true`),
 *    because a write that failed that way may already have been applied. A network error
 *    raised before the request left this machine (DNS, connect) is retried for every request.
 *    `sleep` is injectable so tests stay fast/deterministic.
 *  - API requests do not follow redirects: a 3xx becomes a RedirectError that says which
 *    OPENPROJECT_URL to set (downloads still follow them, see getBinaryByHref).
 *
 * The API key lives only inside the Authorization header and is never logged.
 */
import { NetworkError, OpenProjectError, RedirectError, errorFromResponse } from './errors.js';

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface HttpClientOptions {
  /** OpenProject base URL, e.g. https://op.example.com (with or without trailing slash). */
  url: string;
  /** OpenProject API key. */
  apiKey: string;
  /** Override fetch (tests / custom agents). Defaults to global fetch. */
  fetchImpl?: FetchLike;
  /** Override the delay function (tests). Defaults to real setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Max retry attempts for 429 and for a request that never left this machine (any request), and for
   * other 5xx/network errors (idempotent requests only). Default 3.
   */
  maxRetries?: number;
  /** Base backoff delay in ms (grows as base * 2^attempt). Default 500. */
  backoffBaseMs?: number;
  /**
   * How long to wait, in ms, for the response to start and then for each next part of its body.
   * A slow download that keeps arriving is not cut. Default 30000. 0 disables.
   */
  timeoutMs?: number;
}

export interface RequestOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  headers?: Record<string, string>;
  /**
   * Safe to send again after a 5xx or a network failure that may have reached OpenProject (a second
   * send changes nothing more than the first). Defaults to true for GET, false otherwise.
   */
  idempotent?: boolean;
}

/** Appended to a write that failed with a 5xx, or a network error after it may have left: it was not resent. */
const UNCONFIRMED_WRITE_NOTE =
  'The request may have reached OpenProject: check whether the change was applied before retrying.';

/**
 * Whether a fetch failure happened before any of the request left this machine: the DNS lookup or the
 * TCP connect failed, or the connect timed out. fetch puts the socket error in `cause`; when every
 * address of a host is tried (happy eyeballs), each attempt is in an AggregateError and all must qualify.
 */
function neverSent(err: unknown): boolean {
  const beforeSending = (e: unknown): boolean => {
    const { syscall, code } = (e ?? {}) as { syscall?: unknown; code?: unknown };
    return syscall === 'connect' || syscall === 'getaddrinfo' || code === 'UND_ERR_CONNECT_TIMEOUT';
  };
  const cause = (err as { cause?: unknown } | null)?.cause;
  const attempts = (cause as { errors?: unknown } | null)?.errors;
  if (Array.isArray(attempts)) return attempts.length > 0 && attempts.every(beforeSending);
  return beforeSending(cause);
}

/** fetch's message ("fetch failed") with the code of the socket error in `cause` (ECONNREFUSED, ENOTFOUND, ...). */
function fetchFailureMessage(err: unknown): string {
  const message = (err as Error | null)?.message || 'network request failed';
  const code = ((err as { cause?: unknown } | null)?.cause as { code?: unknown } | null)?.code;
  return typeof code === 'string' && !message.includes(code) ? `${message} (${code})` : message;
}

/**
 * The error for a 3xx answer to an API request. Following it would turn a POST into a GET (301/302) and
 * any write into a GET (303), so the write would be dropped and reported as done, and fetch drops the
 * API key on a redirect to another origin. The message names the target without its query (which may
 * carry sign-in state) and, when the target keeps the request's API path, the base URL that implies.
 */
function redirectError(status: number, location: string | null, url: string, baseUrl: string): RedirectError {
  const start = `The server at OPENPROJECT_URL answered with a redirect (HTTP ${status})`;
  const fix = 'redirects are not followed. Set OPENPROJECT_URL to';
  const servedAt = 'the address OpenProject is served at';
  if (location === null || !URL.canParse(location, url)) {
    return new RedirectError(`${start}; ${fix} ${servedAt}.`, status);
  }
  const target = new URL(location, url);
  const apiPath = new URL(url).pathname.slice(new URL(baseUrl).pathname.replace(/\/$/, '').length);
  const implied = target.pathname.endsWith(apiPath)
    ? `${target.origin}${target.pathname.slice(0, -apiPath.length)}`
    : undefined;
  const to = implied && implied !== baseUrl ? implied : servedAt;
  return new RedirectError(`${start} to ${target.origin}${target.pathname}; ${fix} ${to}.`, status);
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Absolute URL of a HAL href. Host-relative hrefs already carry the sub-path of an
 * OpenProject served under one (`/openproject/api/v3/...`), so they replace the
 * base URL's path instead of being appended to it.
 */
export function resolveHref(baseUrl: string, href: string): string {
  return new URL(href, `${baseUrl.replace(/\/+$/, '')}/`).toString();
}

/** Parse a `Retry-After` header (seconds or HTTP-date) into ms, or undefined. */
export function parseRetryAfter(headerValue: string | null, now: number = Date.now()): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed) * 1000;
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - now);
  return undefined;
}

export class HttpClient {
  readonly baseUrl: string;
  private readonly apiBase: string;
  private readonly authHeader: string;
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly maxRetries: number;
  private readonly backoffBaseMs: number;
  private readonly timeoutMs: number;

  constructor(options: HttpClientOptions) {
    if (!options.url) throw new Error('HttpClient: `url` is required');
    if (!options.apiKey) throw new Error('HttpClient: `apiKey` is required');
    this.baseUrl = options.url.replace(/\/+$/, '');
    this.apiBase = `${this.baseUrl}/api/v3`;
    this.authHeader = `Basic ${Buffer.from(`apikey:${options.apiKey}`).toString('base64')}`;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.sleep = options.sleep ?? defaultSleep;
    this.maxRetries = options.maxRetries ?? 3;
    this.backoffBaseMs = options.backoffBaseMs ?? 500;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  get<T>(path: string, options?: RequestOptions): Promise<T> {
    return this.request<T>('GET', path, options);
  }
  post<T>(path: string, body?: unknown, options?: RequestOptions): Promise<T> {
    return this.request<T>('POST', path, { ...options, body });
  }
  patch<T>(path: string, body?: unknown, options?: RequestOptions): Promise<T> {
    return this.request<T>('PATCH', path, { ...options, body });
  }

  /** GET a HAL href as OpenProject returns it (sub-path included); only hrefs under the API base are sent. */
  async getByHref<T>(href: string, options?: RequestOptions): Promise<T> {
    const url = new URL(resolveHref(this.baseUrl, href));
    const api = new URL(this.apiBase);
    if (url.origin !== api.origin || !url.pathname.startsWith(`${api.pathname}/`)) {
      throw new OpenProjectError(`Not an OpenProject API href: ${href}`, 0);
    }
    return this.get<T>(`${url.pathname.slice(api.pathname.length)}${url.search}`, options);
  }

  private buildUrl(path: string, query?: RequestOptions['query']): string {
    const url = new URL(`${this.apiBase}${path.startsWith('/') ? path : `/${path}`}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value !== undefined) url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  private backoff(attempt: number): number {
    return this.backoffBaseMs * 2 ** attempt;
  }

  private timeoutError(what: string): DOMException {
    return new DOMException(`Request timed out: ${what} ${this.timeoutMs / 1000} s`, 'TimeoutError');
  }

  private async doFetch(url: string, init: RequestInit): Promise<Response> {
    if (!this.timeoutMs) return this.fetchImpl(url, init);
    const controller = new AbortController();
    // fetch rejects with the abort reason, so the error says it timed out (not "This operation was aborted").
    const timer = setTimeout(
      () => controller.abort(this.timeoutError('no response within')),
      this.timeoutMs,
    );
    try {
      return await this.fetchImpl(url, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * The whole response body, failing when nothing more arrives for `timeoutMs`. It cancels the body
   * itself: the signal given to fetch need not reach a body once fetch has returned.
   */
  private async readBody(res: Response): Promise<Buffer> {
    if (!res.body) return Buffer.alloc(0);
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let stalled: { error: DOMException; cancelled: Promise<void> } | undefined;
    const timer = this.timeoutMs
      ? setTimeout(() => {
          const error = this.timeoutError('the response stopped arriving for');
          stalled = { error, cancelled: reader.cancel(error) };
        }, this.timeoutMs)
      : undefined;
    try {
      // Cancelling ends a pending read as if the body were complete, so `stalled` is checked after it.
      for (let part = await reader.read(); !part.done; part = await reader.read()) {
        chunks.push(part.value);
        timer?.refresh();
      }
    } finally {
      clearTimeout(timer);
    }
    if (stalled) {
      await stalled.cancelled;
      throw stalled.error;
    }
    return Buffer.concat(chunks);
  }

  async request<T>(method: string, path: string, options: RequestOptions = {}): Promise<T> {
    const url = this.buildUrl(path, options.query);
    const headers: Record<string, string> = {
      Authorization: this.authHeader,
      Accept: 'application/hal+json',
      ...options.headers,
    };
    // Never follow a redirect (see redirectError): the 3xx itself comes back and is reported.
    const init: RequestInit = { method, headers, redirect: 'manual' };
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    // A 429 is answered before anything is done, and a request that never left this machine did
    // nothing at all, so both may be resent. After a 5xx or any other network failure a write may
    // already have been applied: only idempotent requests are resent, and a write's error says so.
    const idempotent = options.idempotent ?? method === 'GET';
    const note = idempotent ? undefined : UNCONFIRMED_WRITE_NOTE;

    let lastError: OpenProjectError | undefined;
    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      let res: Response;
      let data: Buffer | undefined;
      try {
        res = await this.doFetch(url, init);
        if (res.ok) data = await this.readBody(res);
      } catch (err) {
        const unsent = neverSent(err);
        lastError = new NetworkError(fetchFailureMessage(err), 0, {
          cause: err,
          note: unsent ? undefined : note,
        });
        if ((idempotent || unsent) && attempt < this.maxRetries) {
          await this.sleep(this.backoff(attempt));
          continue;
        }
        throw lastError;
      }

      if (data) return this.parseBody<T>(data);

      const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
      const serverError = res.status >= 500;
      const retryable = res.status === 429 || (serverError && idempotent);
      const body = await this.readErrorBody(res);
      if (retryable && attempt < this.maxRetries) {
        await this.sleep(retryAfterMs ?? this.backoff(attempt));
        continue;
      }
      if (res.status >= 300 && res.status < 400) {
        throw redirectError(res.status, res.headers.get('location'), url, this.baseUrl);
      }
      throw errorFromResponse(res.status, body, { retryAfterMs, note: serverError ? note : undefined });
    }
    // Unreachable in practice; keeps the type checker happy.
    throw lastError ?? new OpenProjectError('request failed after retries', 0);
  }

  /**
   * Download binary content from a HAL href (absolute or host-relative), following redirects.
   * The API key goes only to the OpenProject origin: another origin (e.g. a signed storage
   * URL) is fetched without it, and fetch drops it on a redirect to another origin.
   * Not retried; a network failure, while connecting or while the body arrives, becomes a NetworkError.
   */
  async getBinaryByHref(href: string): Promise<{ contentType: string | null; data: Buffer }> {
    const url = resolveHref(this.baseUrl, href);
    const headers: Record<string, string> = { Accept: '*/*' };
    if (new URL(url).origin === new URL(this.baseUrl).origin) headers['Authorization'] = this.authHeader;
    const toNetworkError = (err: unknown): never => {
      throw new NetworkError(fetchFailureMessage(err), 0, { cause: err });
    };
    const res = await this.doFetch(url, { method: 'GET', headers }).catch(toNetworkError);
    if (!res.ok) throw errorFromResponse(res.status, await this.readErrorBody(res));
    const data = await this.readBody(res).catch(toNetworkError);
    return { contentType: res.headers.get('content-type'), data };
  }

  private parseBody<T>(data: Buffer): T {
    const text = new TextDecoder().decode(data);
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }

  private async readErrorBody(res: Response): Promise<unknown> {
    let text: string;
    try {
      text = new TextDecoder().decode(await this.readBody(res));
    } catch (err) {
      // The status is what callers act on: keep it, and say why OpenProject's own message is missing.
      return `The response body could not be read: ${fetchFailureMessage(err)}`;
    }
    if (!text) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
}
