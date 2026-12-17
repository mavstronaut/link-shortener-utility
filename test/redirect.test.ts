import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { describe, expect, it, vi } from 'vitest';
import type { LinkItem } from '../src/data/types.js';
import { createRedirectHandler, type RedirectRepository } from '../src/handlers/redirect.js';
import type { Logger } from '../src/lib/logger.js';
import type { ClickEventDetail, ClickEventPublisher } from '../src/services/events.js';

const NOW = new Date('2026-07-01T00:00:00.000Z');

function makeItem(overrides: Partial<LinkItem> = {}): LinkItem {
  return {
    slug: 'AbCd1234',
    destination_url: 'https://app.example.com/alerts/1?source=sms&zone=42',
    org_id: 'org_test_1',
    status: 'active',
    created_at: NOW.toISOString(),
    created_by: 'client_abc',
    click_count: 0,
    ...overrides,
  };
}

function makeEvent(opts: {
  method?: string;
  slug?: string;
  rawPath?: string;
  sourceIp?: string;
  userAgent?: string;
  rawQueryString?: string;
}): APIGatewayProxyEventV2 {
  const method = opts.method ?? 'GET';
  const slug = opts.slug ?? 'AbCd1234';
  return {
    version: '2.0',
    routeKey: `${method} /{slug}`,
    rawPath: opts.rawPath ?? `/${slug}`,
    rawQueryString: opts.rawQueryString ?? '',
    headers: opts.userAgent !== undefined ? { 'user-agent': opts.userAgent } : {},
    requestContext: {
      http: { method, sourceIp: opts.sourceIp ?? '203.0.113.7', path: `/${slug}` },
    },
    pathParameters: { slug },
    isBase64Encoded: false,
  } as unknown as APIGatewayProxyEventV2;
}

interface Captured {
  logs: Array<Record<string, unknown>>;
  events: ClickEventDetail[];
}

function makeDeps(
  getResult: LinkItem | null | Error,
  opts: { failSideEffects?: boolean; syncThrow?: boolean } = {},
) {
  const captured: Captured = { logs: [], events: [] };
  const repo: RedirectRepository = {
    get: vi.fn((): Promise<LinkItem | null> =>
      getResult instanceof Error ? Promise.reject(getResult) : Promise.resolve(getResult),
    ),
    incrementClickCount: vi.fn((): Promise<void> => {
      if (opts.syncThrow) throw new Error('sync throttle'); // throws BEFORE returning a promise
      return opts.failSideEffects ? Promise.reject(new Error('throttled')) : Promise.resolve();
    }),
  };
  const publisher: ClickEventPublisher = {
    publish: vi.fn((d: ClickEventDetail): Promise<void> => {
      if (opts.syncThrow) throw new Error('sync bus');
      if (opts.failSideEffects) return Promise.reject(new Error('bus down'));
      captured.events.push(d);
      return Promise.resolve();
    }),
  };
  const record =
    (level: string) =>
    (fields: Record<string, unknown>): void => {
      captured.logs.push({ level, ...fields });
    };
  const logger: Logger = { info: record('info'), warn: record('warn'), error: record('error') };
  const handler = createRedirectHandler({ repo, publisher, logger, now: () => NOW });
  return { handler, repo, publisher, captured };
}

function clickLog(captured: Captured): Record<string, unknown> | undefined {
  return captured.logs.find((l) => l.event === 'click');
}

describe('method handling', () => {
  it('returns 405 with Allow header for non-GET/HEAD and never touches the DB', async () => {
    const { handler, repo } = makeDeps(makeItem());
    const res = await handler(makeEvent({ method: 'POST' }));
    expect(res.statusCode).toBe(405);
    expect(res.headers?.Allow).toBe('GET, HEAD');
    expect(repo.get).not.toHaveBeenCalled();
  });
});

describe('slug regex gate', () => {
  it('404s a malformed slug with no DB lookup and does not log the raw value', async () => {
    const { handler, repo, captured } = makeDeps(makeItem());
    const res = await handler(makeEvent({ slug: 'not-a-slug!!' }));
    expect(res.statusCode).toBe(404);
    expect(repo.get).not.toHaveBeenCalled();
    const log = clickLog(captured);
    expect(log?.outcome).toBe('not_found');
    expect(log).not.toHaveProperty('slug'); // raw invalid input never logged
  });
});

describe('active link → 302', () => {
  it('redirects with the stored destination and a short private cache', async () => {
    const { handler } = makeDeps(makeItem());
    const res = await handler(makeEvent({}));
    expect(res.statusCode).toBe(302);
    expect(res.headers?.Location).toBe('https://app.example.com/alerts/1?source=sms&zone=42');
    expect(res.headers?.['Cache-Control']).toBe('private, max-age=60');
    expect(res.body).toBeUndefined();
  });

  it('drops the short link’s own query string (never merges into destination)', async () => {
    const { handler } = makeDeps(makeItem());
    const res = await handler(makeEvent({ rawQueryString: 'evil=1&x=2' }));
    // Location is exactly the stored destination — request query is not appended.
    expect(res.headers?.Location).toBe('https://app.example.com/alerts/1?source=sms&zone=42');
  });

  it('increments the counter and emits a click event (fire-and-forget)', async () => {
    const { handler, repo, publisher, captured } = makeDeps(makeItem());
    await handler(makeEvent({ userAgent: 'Mozilla/5.0 Chrome/120 Safari/537.36' }));
    expect(repo.incrementClickCount).toHaveBeenCalledWith('AbCd1234');
    expect(publisher.publish).toHaveBeenCalledTimes(1);
    expect(captured.events[0]).toEqual({
      slug: 'AbCd1234',
      org_id: 'org_test_1',
      outcome: 'redirected',
      timestamp: NOW.toISOString(),
      ua_family: 'chrome',
    });
  });
});

describe('uniform 404 for missing / disabled / expired', () => {
  it('produces byte-identical responses for all three (GET)', async () => {
    const missing = await makeDeps(null).handler(makeEvent({}));
    const disabled = await makeDeps(makeItem({ status: 'disabled' })).handler(makeEvent({}));
    const expired = await makeDeps(makeItem({ expires_at_epoch: 1_000_000_000 })).handler(
      makeEvent({}),
    );

    expect(missing.statusCode).toBe(404);
    expect(JSON.stringify(disabled)).toBe(JSON.stringify(missing));
    expect(JSON.stringify(expired)).toBe(JSON.stringify(missing));
  });

  it('does NOT emit an event or increment for a missing slug (no org context)', async () => {
    const { handler, repo, publisher, captured } = makeDeps(null);
    await handler(makeEvent({}));
    expect(repo.incrementClickCount).not.toHaveBeenCalled();
    expect(publisher.publish).not.toHaveBeenCalled();
    const log = clickLog(captured);
    expect(log?.outcome).toBe('not_found');
    expect(log).not.toHaveProperty('org_id');
    expect(log?.slug).toBe('AbCd1234'); // valid slug that simply didn't match
  });

  it('DOES emit an event for a disabled link (real link was clicked)', async () => {
    const { handler, publisher, captured } = makeDeps(makeItem({ status: 'disabled' }));
    await handler(makeEvent({}));
    expect(publisher.publish).toHaveBeenCalledTimes(1);
    expect(captured.events[0]?.outcome).toBe('disabled');
  });

  it('treats an expired active link as expired', async () => {
    const { handler, captured } = makeDeps(makeItem({ expires_at_epoch: 1_000_000_000 }));
    await handler(makeEvent({}));
    expect(captured.events[0]?.outcome).toBe('expired');
  });
});

describe('HEAD', () => {
  it('mirrors GET semantics with no body (302)', async () => {
    const { handler } = makeDeps(makeItem());
    const res = await handler(makeEvent({ method: 'HEAD' }));
    expect(res.statusCode).toBe(302);
    expect(res.headers?.Location).toBe('https://app.example.com/alerts/1?source=sms&zone=42');
    expect(res.body).toBeUndefined();
  });

  it('returns 404 with no body for a missing slug', async () => {
    const { handler } = makeDeps(null);
    const res = await handler(makeEvent({ method: 'HEAD' }));
    expect(res.statusCode).toBe(404);
    expect(res.body).toBeUndefined();
  });
});

describe('privacy of the click log', () => {
  it('logs a truncated IP, never the full source IP', async () => {
    const { handler, captured } = makeDeps(makeItem());
    await handler(makeEvent({ sourceIp: '203.0.113.7' }));
    const log = clickLog(captured);
    expect(log?.client_ip_truncated).toBe('203.0.113.0/24');
    expect(JSON.stringify(captured.logs)).not.toContain('203.0.113.7');
  });

  it('omits the IP field when the source IP is unparseable', async () => {
    const { handler, captured } = makeDeps(makeItem());
    await handler(makeEvent({ sourceIp: 'garbage' }));
    expect(clickLog(captured)).not.toHaveProperty('client_ip_truncated');
  });
});

describe('error handling', () => {
  it('returns a generic 500 on an unexpected repository error and emits no event', async () => {
    const { handler, publisher, captured } = makeDeps(new Error('dynamo exploded'));
    const res = await handler(makeEvent({}));
    expect(res.statusCode).toBe(500);
    expect(publisher.publish).not.toHaveBeenCalled();
    // The internal error message must not appear in the response body.
    expect(res.body ?? '').not.toContain('dynamo exploded');
    // It is logged server-side (message only) for observability.
    expect(captured.logs.some((l) => l.event === 'redirect_error')).toBe(true);
  });

  it('still returns the 302 even if the counter and event both fail', async () => {
    const { handler } = makeDeps(makeItem(), { failSideEffects: true });
    const res = await handler(makeEvent({}));
    expect(res.statusCode).toBe(302);
    // allow the swallowed rejections to settle without surfacing
    await new Promise((r) => setTimeout(r, 0));
  });

  it('still returns the 302 even if telemetry throws SYNCHRONOUSLY', async () => {
    const { handler } = makeDeps(makeItem(), { syncThrow: true });
    const res = await handler(makeEvent({}));
    expect(res.statusCode).toBe(302);
    await new Promise((r) => setTimeout(r, 0));
  });
});

describe('destination re-validation (defense-in-depth)', () => {
  it('serves a uniform 404 for an active link whose stored destination is not https', async () => {
    const { handler, publisher, captured } = makeDeps(
      makeItem({ destination_url: 'http://app.example.com/x' }),
    );
    const res = await handler(makeEvent({}));
    expect(res.statusCode).toBe(404);
    expect(publisher.publish).not.toHaveBeenCalled();
    expect(captured.logs.some((l) => l.event === 'invalid_destination')).toBe(true);
  });

  it('serves a 404 for an active link whose destination contains a control character', async () => {
    // Build the bad value without literal control bytes in the source.
    const bad = 'https://app.example.com/a' + String.fromCharCode(13, 10) + 'Set-Cookie: x=1';
    const { handler } = makeDeps(makeItem({ destination_url: bad }));
    expect((await handler(makeEvent({}))).statusCode).toBe(404);
  });
});
