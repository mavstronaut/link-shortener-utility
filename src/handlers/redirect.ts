/**
 * Public redirect handler: `GET /{slug}` → 302 (SPEC.md §4.1, §6.4, §7).
 *
 * Behavior contract:
 *  - Slug must match `^[A-Za-z0-9]{8}$`; anything else is 404 with NO DB lookup
 *    (cheap rejection of malformed/enumeration traffic — SPEC.md §6.5).
 *  - active + not expired → 302 to the stored destination + short private cache.
 *  - missing / disabled / expired → an IDENTICAL 404 (never reveal which).
 *  - No cookies. No query params read or forwarded — the short link's own query
 *    string is dropped, never merged into the destination.
 *  - HEAD is supported (same semantics, empty body). Other methods → 405.
 *  - Click counter + EventBridge event are best-effort: both run concurrently and
 *    are awaited inside the invocation (Lambda freezes the environment once the
 *    handler resolves), bounded by a short time budget so a slow dependency
 *    never meaningfully delays the redirect. Failures and timeouts are logged
 *    and never change the response (SPEC.md §7).
 *  - All error responses are generic; no internals leak (SPEC.md §6.4).
 *
 * This module is the pure, testable core. The Lambda entrypoint that wires real
 * AWS clients from env lives in `redirect.lambda.ts`.
 */

import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
  Context,
} from 'aws-lambda';
import { isExpired, type LinkRepository } from '../data/repository.js';
import { createLogger, type Logger } from '../lib/logger.js';
import { classifyUserAgent, truncateIp } from '../lib/privacy.js';
import { isValidSlug } from '../lib/slug.js';
import type { ClickEventPublisher, ClickOutcome } from '../services/events.js';

/** Only the two repository methods the redirect path is allowed to use. */
export type RedirectRepository = Pick<LinkRepository, 'get' | 'incrementClickCount'>;

export interface RedirectHandlerDeps {
  repo: RedirectRepository;
  publisher: ClickEventPublisher;
  logger?: Logger;
  now?: () => Date;
  /**
   * Upper bound, in ms, on how long a redirect waits for click telemetry
   * before returning anyway. Defaults to {@link DEFAULT_TELEMETRY_BUDGET_MS}.
   */
  telemetryBudgetMs?: number;
}

/** Default ceiling on how long a redirect waits for click telemetry (ms). */
export const DEFAULT_TELEMETRY_BUDGET_MS = 50;

const REDIRECT_CACHE_CONTROL = 'private, max-age=60';
const NOT_FOUND_BODY =
  '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
  '<meta name="robots" content="noindex"><title>Link unavailable</title></head>' +
  '<body><p>This link is no longer available.</p></body></html>';

/** Uniform 404 for missing/disabled/expired — must be byte-identical across all three. */
function notFoundResponse(withBody: boolean): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode: 404,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
    ...(withBody ? { body: NOT_FOUND_BODY } : {}),
  };
}

function redirectResponse(destination: string): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode: 302,
    headers: {
      Location: destination,
      'Cache-Control': REDIRECT_CACHE_CONTROL,
    },
  };
}

function methodNotAllowedResponse(): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode: 405,
    headers: {
      Allow: 'GET, HEAD',
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  };
}

function serverErrorResponse(withBody: boolean): APIGatewayProxyStructuredResultV2 {
  return {
    statusCode: 500,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    },
    ...(withBody
      ? { body: '<!doctype html><title>Error</title><p>Something went wrong.</p>' }
      : {}),
  };
}

export function createRedirectHandler(deps: RedirectHandlerDeps) {
  const logger = deps.logger ?? createLogger({ service: 'shortlink' });
  const now = deps.now ?? (() => new Date());
  const telemetryBudgetMs =
    deps.telemetryBudgetMs !== undefined &&
    Number.isFinite(deps.telemetryBudgetMs) &&
    deps.telemetryBudgetMs >= 0
      ? deps.telemetryBudgetMs
      : DEFAULT_TELEMETRY_BUDGET_MS;

  return async function handler(
    event: APIGatewayProxyEventV2,
    _context?: Context,
  ): Promise<APIGatewayProxyStructuredResultV2> {
    const method = event.requestContext.http.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return methodNotAllowedResponse();
    }
    const withBody = method !== 'HEAD';

    // Extract the slug from the route param, falling back to the raw path.
    const rawSlug = event.pathParameters?.slug ?? event.rawPath.replace(/^\/+/, '');

    const timestamp = now().toISOString();
    const uaFamily = classifyUserAgent(event.headers['user-agent'] ?? event.headers['User-Agent']);
    const clientIp = truncateIp(event.requestContext.http.sourceIp);

    // Malformed slug: reject before any DB lookup. Do not log the raw value
    // (arbitrary attacker-controlled input / log-spam) — only the outcome.
    if (!isValidSlug(rawSlug)) {
      logClick(logger, {
        outcome: 'not_found',
        timestamp,
        ua_family: uaFamily,
        client_ip_truncated: clientIp,
      });
      return notFoundResponse(withBody);
    }
    const slug = rawSlug;

    let response: APIGatewayProxyStructuredResultV2;
    let outcome: ClickOutcome;
    let orgId: string | undefined;
    // Telemetry fires only for genuine clicks on a real, servable link.
    let emitTelemetry = false;

    try {
      const item = await deps.repo.get(slug);
      if (!item) {
        outcome = 'not_found';
        response = notFoundResponse(withBody);
      } else {
        orgId = item.org_id;
        if (item.status !== 'active') {
          outcome = 'disabled';
          response = notFoundResponse(withBody);
          emitTelemetry = true;
        } else if (isExpired(item, Math.floor(now().getTime() / 1000))) {
          outcome = 'expired';
          response = notFoundResponse(withBody);
          emitTelemetry = true;
        } else if (!isSafeRedirectTarget(item.destination_url)) {
          // Defense-in-depth: an active link whose stored destination is not a
          // control-char-free https URL should be impossible (allowlist writes
          // a normalized href), so treat it as data corruption — never emit an
          // unvalidated Location. Fail safe to the uniform 404 and alarm via an
          // error log; do not count it as a click.
          logger.error({ event: 'invalid_destination', slug });
          outcome = 'not_found';
          response = notFoundResponse(withBody);
        } else {
          outcome = 'redirected';
          response = redirectResponse(item.destination_url);
          emitTelemetry = true;
        }
      }
    } catch (err) {
      // Unexpected (e.g. DynamoDB) failure → generic 500 (alarms on 5xx, §10).
      logger.error({
        event: 'redirect_error',
        slug,
        message: err instanceof Error ? err.message : 'unknown error',
      });
      return serverErrorResponse(withBody);
    }

    // Telemetry for matched links only (a match means a real link was clicked).
    // Both tasks start now and run concurrently; each swallows its own errors
    // so telemetry can never affect the response (§7).
    let telemetry: Promise<void> | undefined;
    if (emitTelemetry && orgId !== undefined) {
      const org = orgId;
      telemetry = settleWithinBudget(
        [
          {
            name: 'click_count',
            run: () => deps.repo.incrementClickCount(slug),
            onError: (err) => logger.warn({ event: 'click_count_failed', slug, message: msg(err) }),
          },
          {
            name: 'click_event',
            run: () =>
              deps.publisher.publish({
                slug,
                org_id: org,
                outcome,
                timestamp,
                ua_family: uaFamily,
              }),
            onError: (err) => logger.warn({ event: 'click_event_failed', slug, message: msg(err) }),
          },
        ],
        telemetryBudgetMs,
        (pending) =>
          logger.warn({
            event: 'click_telemetry_timeout',
            slug,
            budget_ms: telemetryBudgetMs,
            pending,
          }),
      );
    }

    logClick(logger, {
      outcome,
      timestamp,
      ua_family: uaFamily,
      client_ip_truncated: clientIp,
      slug,
      ...(orgId !== undefined ? { org_id: orgId } : {}),
    });

    // Await telemetry INSIDE the invocation: Lambda freezes the execution
    // environment as soon as this promise resolves, so un-awaited work could be
    // paused until the next invocation or lost. The wait is bounded by the
    // budget, and settleWithinBudget never rejects.
    if (telemetry) await telemetry;

    return response;
  };
}

function msg(err: unknown): string {
  return err instanceof Error ? err.message : 'unknown error';
}

interface TelemetryTask {
  name: string;
  run: () => Promise<unknown>;
  onError: (err: unknown) => void;
}

/**
 * Run best-effort tasks concurrently and wait for them to settle, but for no
 * longer than `budgetMs`. Never rejects: each task's failure goes to its own
 * `onError`, and if the budget runs out first `onTimeout` gets the names of the
 * tasks still pending (they keep running; any later failure is still logged).
 * `Promise.resolve().then(task)` converts a SYNCHRONOUS throw inside a task into
 * a rejection, so a misbehaving repository/publisher can never crash the request
 * or discard the response (§7). The timer is always cleared so it never holds
 * the event loop open.
 */
async function settleWithinBudget(
  tasks: readonly TelemetryTask[],
  budgetMs: number,
  onTimeout: (pending: string[]) => void,
): Promise<void> {
  const pending = new Set(tasks.map((t) => t.name));
  const settled = Promise.allSettled(
    tasks.map((t) =>
      Promise.resolve()
        .then(t.run)
        .catch(t.onError)
        .finally(() => pending.delete(t.name)),
    ),
  ).then(() => 'settled' as const);

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), budgetMs);
  });

  try {
    if ((await Promise.race([settled, timedOut])) === 'timeout') {
      onTimeout([...pending]);
    }
  } catch {
    // Only reachable if onTimeout itself throws; telemetry must never surface.
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Redirect-time re-assertion of the stored destination (defense-in-depth for the
 * §6.1 allowlist): must be an `https:` URL with no control characters, so a
 * value written around the validator can never produce a non-https Location or
 * inject response headers via CR/LF.
 */
function isSafeRedirectTarget(url: string): boolean {
  if (!url.startsWith('https://')) return false;
  // Reject any C0 control char or DEL (0x7f); CR/LF could split headers.
  for (let i = 0; i < url.length; i++) {
    const code = url.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/** Build the click log entry from ONLY privacy-safe fields (SPEC.md §6.4). */
function logClick(
  logger: Logger,
  fields: {
    outcome: ClickOutcome;
    timestamp: string;
    ua_family: string;
    client_ip_truncated: string | undefined;
    slug?: string;
    org_id?: string;
  },
): void {
  logger.info({
    event: 'click',
    outcome: fields.outcome,
    timestamp: fields.timestamp,
    ua_family: fields.ua_family,
    // Omit the field entirely when the IP could not be truncated.
    ...(fields.client_ip_truncated !== undefined
      ? { client_ip_truncated: fields.client_ip_truncated }
      : {}),
    ...(fields.slug !== undefined ? { slug: fields.slug } : {}),
    ...(fields.org_id !== undefined ? { org_id: fields.org_id } : {}),
  });
}
