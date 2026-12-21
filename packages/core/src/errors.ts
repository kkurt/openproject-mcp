/**
 * Typed error hierarchy for OpenProject API failures.
 *
 * Every non-2xx HTTP response is turned into one of these: a 3xx by HttpClient (which does not
 * follow redirects), the others via {@link errorFromResponse}.
 * Errors are never swallowed and never carry the API key.
 */

export interface OpenProjectErrorDetail {
  message: string;
  errorIdentifier?: string;
}

export interface OpenProjectErrorOptions {
  details?: OpenProjectErrorDetail[];
  /** Parsed response body (already secret-free). */
  body?: unknown;
  cause?: unknown;
  /** For 429 responses: how long to wait before retrying, in ms. */
  retryAfterMs?: number;
  /** A sentence appended to the message (e.g. that a failed write may have been applied). */
  note?: string;
}

/** `message` followed by `note` as a sentence of its own. */
function withNote(message: string, note: string | undefined): string {
  if (!note) return message;
  return `${message}${/[.!?]$/.test(message.trimEnd()) ? '' : '.'} ${note}`;
}

/** Base class for all OpenProject client errors. */
export class OpenProjectError extends Error {
  readonly status: number;
  readonly details: OpenProjectErrorDetail[];
  readonly body: unknown;
  readonly retryAfterMs: number | undefined;

  constructor(message: string, status: number, options: OpenProjectErrorOptions = {}) {
    super(withNote(message, options.note), options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = new.target.name;
    this.status = status;
    this.details = options.details ?? [];
    this.body = options.body;
    this.retryAfterMs = options.retryAfterMs;
    // Preserve the prototype chain when targeting ES2022 with downleveled classes.
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** 3xx — the server answered with a redirect, which HttpClient does not follow for API requests. */
export class RedirectError extends OpenProjectError {}
/** 401 / 403 — authentication or authorization failed. */
export class AuthError extends OpenProjectError {}
/** 404 — resource not found. */
export class NotFoundError extends OpenProjectError {}
/** 409 — lockVersion conflict; the resource changed under us. */
export class ConflictError extends OpenProjectError {}
/** 422 — request understood but semantically invalid (e.g. disallowed status transition). */
export class UnprocessableError extends OpenProjectError {}
/** 429 — rate limited. Check {@link OpenProjectError.retryAfterMs}. */
export class RateLimitError extends OpenProjectError {}
/** 5xx — server side failure. */
export class ServerError extends OpenProjectError {}
/** Transport failure (DNS, socket, timeout) before a complete response was received. status === 0. */
export class NetworkError extends OpenProjectError {}
/** A successful answer that OpenProject would not give: another server is at that address. status === 0. */
export class NotOpenProjectError extends OpenProjectError {}

/** Pull a human message + per-field details out of an OpenProject HAL error body. */
export function extractErrorInfo(status: number, body: unknown): { message: string; details: OpenProjectErrorDetail[] } {
  const noMessage = `HTTP ${status} without an OpenProject error message`;
  if (body && typeof body === 'object') {
    const b = body as Record<string, unknown>;
    const message = typeof b['message'] === 'string' ? b['message'] : noMessage;
    const details: OpenProjectErrorDetail[] = [];
    const embedded = b['_embedded'] as Record<string, unknown> | undefined;
    const errs = embedded?.['errors'];
    if (Array.isArray(errs)) {
      for (const e of errs) {
        if (e && typeof e === 'object') {
          const eo = e as Record<string, unknown>;
          details.push({
            message: typeof eo['message'] === 'string' ? eo['message'] : String(eo['message'] ?? ''),
            errorIdentifier: typeof eo['errorIdentifier'] === 'string' ? eo['errorIdentifier'] : undefined,
          });
        }
      }
    }
    if (details.length === 0 && typeof b['errorIdentifier'] === 'string') {
      details.push({ message, errorIdentifier: b['errorIdentifier'] });
    }
    return { message, details };
  }
  if (typeof body === 'string' && body.trim()) {
    return { message: body, details: [] };
  }
  return { message: noMessage, details: [] };
}

/**
 * One line for an HTML error page (from a proxy or another web server), with its title or else the start
 * of its visible text; undefined for any other body.
 */
function htmlPageMessage(status: number, body: unknown): string | undefined {
  if (typeof body !== 'string') return undefined;
  // In every search here an unclosed tag or comment runs to the end (`|$`), so it passes over the page only
  // once: without that, a malformed page takes seconds. The cut bounds the rest.
  const page = body.slice(0, 1_000_000).replace(/<\?[^>]*(?:>|$)|<!--[^]*?(?:-->|$)/g, '');
  if (!/^\s*<(!doctype html|html)\b/i.test(page)) return undefined;
  const title = /<title[^>]*(?:>([^<]*)|$)/i.exec(page)?.[1] ?? '';
  const text = page.replace(/<(script|style)\b[^]*?(?:<\/\1>|$)/gi, ' ').replace(/<[^>]*(?:>|$)/g, ' ');
  // The last replace drops half of an emoji that the cut at 200 split.
  const says = [title, text]
    .map((s) => s.replace(/\s+/g, ' ').trim().slice(0, 200).replace(/[\ud800-\udbff]$/, ''))
    .find((s) => s !== '');
  return `HTTP ${status} with a web page instead of an API answer${says ? ` ("${says}")` : ''}`;
}

/**
 * Build the correct typed error for an HTTP status + parsed body. `note` is
 * appended to the server's message (e.g. that a failed write may have been applied).
 */
export function errorFromResponse(
  status: number,
  body: unknown,
  extra: { retryAfterMs?: number; note?: string } = {},
): OpenProjectError {
  const info = extractErrorInfo(status, body);
  const details = info.details;
  const message = htmlPageMessage(status, body) ?? info.message;
  const options: OpenProjectErrorOptions = { details, body, retryAfterMs: extra.retryAfterMs, note: extra.note };
  if (status === 401 || status === 403) return new AuthError(message, status, options);
  if (status === 404) return new NotFoundError(message, status, options);
  if (status === 409) return new ConflictError(message, status, options);
  if (status === 422) return new UnprocessableError(message, status, options);
  if (status === 429) return new RateLimitError(message, status, options);
  if (status >= 500) return new ServerError(message, status, options);
  return new OpenProjectError(message, status, options);
}
