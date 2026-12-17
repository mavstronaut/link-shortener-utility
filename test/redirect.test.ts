import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { describe, expect, it, vi } from 'vitest';
import type { LinkItem } from '../src/data/types.js';
import {
  createRedirectHandler,
  DEFAULT_TELEMETRY_BUDGET_MS,
  type RedirectRepository,
} from '../src/handlers/redirect.js';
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
  opts: {
    failSideEffects?: boolean;
    syncThrow?: boolean;
    telemetryBudgetMs?: number;
    /** Replace the counter implementation (e.g. a slow or hanging promise). */
    incrementImpl?: () => Promise<void>;
    /** Replace the publish implementation; the default records the event. */
    publishImpl?: (d: ClickEventDetail) => Promise<void>;
  } = {},
) {
  const captured: Captured = { logs: [], events: [] };
  const repo: RedirectRepository = {
    get: vi.fn((): Promise<LinkItem | null> =>
      getResult instanceof Error ? Promise.reject(getResult) : Promise.resolve(getResult),
    ),
    incrementClickCount: vi.fn((): Promise<void> => {
      if (opts.incrementImpl) return opts.incrementImpl();
      if (opts.syncThrow) throw new Error('sync throttle'); // throws BEFORE returning a promise
      return opts.failSideEffects ? Promise.reject(new Error('throttled')) : Promise.resolve();
    }),
  };
  const publisher: ClickEventPublisher = {
    publish: vi.fn((d: ClickEventDetail): Promise<void> => {
      if (opts.publishImpl) return opts.publishImpl(d);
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
  const handler = createRedirectHandler({
    repo,
    publisher,
    logger,
    now: () => NOW,
    ...(opts.telemetryBudgetMs !== undefined ? { telemetryBudgetMs: opts.telemetryBudgetMs } : {}),
  });
  return { handler, repo, publisher, captured };
}

/** A promise that resolves after `ms` and records that it completed. */
function delayed(ms: number, onDone: () => void): Promise<void> {
  return new Promise((resolve) =>
    setTimeout(() => {
      onDone();
      resolve();
    }, ms),
  );
}

function warnEvents(captured: Captured): unknown[] {
  return captured.logs.filter((l) => l.level === 'warn').map((l) => l.event);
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

  it('increments the counter and emits a click event', async () => {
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
    const { handler, captured } = makeDeps(makeItem(), { failSideEffects: true });
    const res = await handler(makeEvent({}));
    expect(res.statusCode).toBe(302);
    expect(res.headers?.Location).toBe('https://app.example.com/alerts/1?source=sms&zone=42');
    // Both rejections were settled (and logged) inside the invocation.
    expect(warnEvents(captured)).toEqual(
      expect.arrayContaining(['click_count_failed', 'click_event_failed']),
    );
    expect(warnEvents(captured)).not.toContain('click_telemetry_timeout');
    expect(clickLog(captured)?.outcome).toBe('redirected');
  });

  it('still returns the 302 even if telemetry throws SYNCHRONOUSLY', async () => {
    const { handler, captured } = makeDeps(makeItem(), { syncThrow: true });
    const res = await handler(makeEvent({}));
    expect(res.statusCode).toBe(302);
    expect(warnEvents(captured)).toEqual(
      expect.arrayContaining(['click_count_failed', 'click_event_failed']),
    );
  });

  it('returns the uniform 404 for a disabled link even if telemetry rejects', async () => {
    const { handler, captured } = makeDeps(makeItem({ status: 'disabled' }), {
      failSideEffects: true,
    });
    const res = await handler(makeEvent({}));
    const missing = await makeDeps(null).handler(makeEvent({}));
    expect(JSON.stringify(res)).toBe(JSON.stringify(missing));
    expect(warnEvents(captured)).toContain('click_count_failed');
  });
});

describe('click telemetry is awaited within a bounded budget (Lambda freeze, F-1)', () => {
  it('has completed both telemetry calls by the time the handler resolves', async () => {
    let counted = false;
    let published = false;
    const { handler, captured } = makeDeps(makeItem(), {
      telemetryBudgetMs: 1_000,
      incrementImpl: () => delayed(5, () => (counted = true)),
      publishImpl: () => delayed(10, () => (published = true)),
    });
    const res = await handler(makeEvent({}));
    expect(res.statusCode).toBe(302);
    expect(counted).toBe(true);
    expect(published).toBe(true);
    expect(warnEvents(captured)).toEqual([]);
  });

  it('runs the counter and the event concurrently, not one after the other', async () => {
    const started: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const { handler } = makeDeps(makeItem(), {
      telemetryBudgetMs: 1_000,
      incrementImpl: () => {
        started.push('count');
        return gate;
      },
      publishImpl: () => {
        started.push('event');
        release();
        return Promise.resolve();
      },
    });
    // Would deadlock past the budget if publish only started after the counter.
    const t0 = performance.now();
    await handler(makeEvent({}));
    expect(started).toEqual(['count', 'event']);
    expect(performance.now() - t0).toBeLessThan(500);
  });

  it('does not block the response beyond the budget when telemetry hangs', async () => {
    const budget = 25;
    let published = false;
    const { handler, captured } = makeDeps(makeItem(), {
      telemetryBudgetMs: budget,
      incrementImpl: () => new Promise<void>(() => {}), // never settles
      publishImpl: () => delayed(1, () => (published = true)),
    });
    const t0 = performance.now();
    const res = await handler(makeEvent({}));
    const elapsed = performance.now() - t0;

    expect(res.statusCode).toBe(302);
    expect(res.headers?.Location).toBe('https://app.example.com/alerts/1?source=sms&zone=42');
    expect(res.headers?.['Cache-Control']).toBe('private, max-age=60');
    // Waited for the budget (timers may fire ~1 ms early), but not much longer.
    expect(elapsed).toBeGreaterThanOrEqual(budget - 5);
    expect(elapsed).toBeLessThan(budget + 250);
    // The fast task still finished; the hung one is reported as pending.
    expect(published).toBe(true);
    const timeout = captured.logs.find((l) => l.event === 'click_telemetry_timeout');
    expect(timeout).toMatchObject({
      level: 'warn',
      slug: 'AbCd1234',
      budget_ms: budget,
      pending: ['click_count'],
    });
    expect(clickLog(captured)?.outcome).toBe('redirected');
  });

  it('uses the default budget when none is given and still returns on a hang', async () => {
    const { handler, captured } = makeDeps(makeItem(), {
      incrementImpl: () => new Promise<void>(() => {}),
      publishImpl: () => new Promise<void>(() => {}),
    });
    const t0 = performance.now();
    const res = await handler(makeEvent({}));
    expect(res.statusCode).toBe(302);
    expect(performance.now() - t0).toBeLessThan(DEFAULT_TELEMETRY_BUDGET_MS + 250);
    const timeout = captured.logs.find((l) => l.event === 'click_telemetry_timeout');
    expect(timeout?.budget_ms).toBe(DEFAULT_TELEMETRY_BUDGET_MS);
    expect(timeout?.pending).toEqual(['click_count', 'click_event']);
  });

  it('never waits on telemetry for a not_found slug', async () => {
    const { handler, repo, publisher, captured } = makeDeps(null, {
      telemetryBudgetMs: 1_000,
      incrementImpl: () => new Promise<void>(() => {}),
    });
    const t0 = performance.now();
    const res = await handler(makeEvent({}));
    expect(res.statusCode).toBe(404);
    expect(performance.now() - t0).toBeLessThan(500);
    expect(repo.incrementClickCount).not.toHaveBeenCalled();
    expect(publisher.publish).not.toHaveBeenCalled();
    expect(warnEvents(captured)).toEqual([]);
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
