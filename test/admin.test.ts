import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { describe, expect, it } from 'vitest';
import { JwtError, type JwtVerifier, type Principal } from '../src/auth/jwt.js';
import {
  InvalidCursorError,
  LinkNotFoundError,
  type LinkRepository,
} from '../src/data/repository.js';
import type { CreateLinkInput, LinkItem, ListPage } from '../src/data/types.js';
import { createAdminHandler } from '../src/handlers/admin.js';
import type { Logger } from '../src/lib/logger.js';

const ALLOWLIST = ['app.example.com'];
const SHORT_DOMAIN = 'uat.example.link';
const CREATED_AT = '2026-07-01T00:00:00.000Z';

/** Minimal in-memory repository (non-async to satisfy require-await). */
function makeFakeRepo(): LinkRepository & { items: Map<string, LinkItem> } {
  const items = new Map<string, LinkItem>();
  let n = 0;
  return {
    items,
    create(input: CreateLinkInput) {
      const reuse = input.reuseExisting ?? true;
      if (reuse) {
        for (const it of items.values()) {
          if (
            it.status === 'active' &&
            it.org_id === input.orgId &&
            it.destination_url === input.destinationUrl
          ) {
            return Promise.resolve({ item: it, reused: true });
          }
        }
      }
      n += 1;
      const item: LinkItem = {
        slug: `Slug${String(n).padStart(4, '0')}`,
        destination_url: input.destinationUrl,
        org_id: input.orgId,
        status: 'active',
        created_at: CREATED_AT,
        created_by: input.createdBy,
        click_count: 0,
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.expiresAtEpoch !== undefined ? { expires_at_epoch: input.expiresAtEpoch } : {}),
      };
      items.set(item.slug, item);
      return Promise.resolve({ item, reused: false });
    },
    get(slug: string) {
      return Promise.resolve(items.get(slug) ?? null);
    },
    listByOrg(orgId: string): Promise<ListPage> {
      return Promise.resolve({ items: [...items.values()].filter((i) => i.org_id === orgId) });
    },
    disable(slug: string) {
      const it = items.get(slug);
      if (!it) return Promise.reject(new LinkNotFoundError(slug));
      it.status = 'disabled';
      return Promise.resolve(it);
    },
    incrementClickCount() {
      return Promise.resolve();
    },
  };
}

const silentLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };

function principalVerifier(scopes: string[], clientId = 'client_abc'): JwtVerifier {
  const principal: Principal = { clientId, scopes };
  return () => Promise.resolve(principal);
}
const rejectingVerifier: JwtVerifier = () => Promise.reject(new JwtError('ERR_JWT_EXPIRED'));

function makeHandler(verifyJwt: JwtVerifier, repo = makeFakeRepo()) {
  const handler = createAdminHandler({
    repo,
    verifyJwt,
    allowlist: ALLOWLIST,
    shortDomain: SHORT_DOMAIN,
    logger: silentLogger,
    now: () => new Date(CREATED_AT),
  });
  return { handler, repo };
}

function event(opts: {
  method: string;
  path: string;
  auth?: string | false; // false = omit header
  body?: unknown;
  query?: Record<string, string>;
}): APIGatewayProxyEventV2 {
  const headers: Record<string, string> = {};
  if (opts.auth !== false) headers.authorization = opts.auth ?? 'Bearer valid.token.here';
  return {
    version: '2.0',
    routeKey: `${opts.method} ${opts.path}`,
    rawPath: opts.path,
    rawQueryString: '',
    headers,
    queryStringParameters: opts.query,
    requestContext: { http: { method: opts.method, sourceIp: '203.0.113.7', path: opts.path } },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    isBase64Encoded: false,
  } as unknown as APIGatewayProxyEventV2;
}

function body(res: { body?: string | undefined }): Record<string, unknown> {
  return JSON.parse(res.body ?? '{}') as Record<string, unknown>;
}

const WRITE = ['links:write', 'links:read'];
const READ = ['links:read'];

describe('authentication', () => {
  it('401 with WWW-Authenticate when the Authorization header is missing', async () => {
    const { handler } = makeHandler(principalVerifier(WRITE));
    const res = await handler(event({ method: 'GET', path: '/-/api/v1/links', auth: false }));
    expect(res.statusCode).toBe(401);
    expect(res.headers?.['WWW-Authenticate']).toBe('Bearer');
    expect(body(res).error).toBe('missing_token');
  });

  it('401 when the Authorization header is not a Bearer token', async () => {
    const { handler } = makeHandler(principalVerifier(WRITE));
    const res = await handler(event({ method: 'GET', path: '/-/api/v1/links', auth: 'Basic abc' }));
    expect(res.statusCode).toBe(401);
  });

  it('401 when the token fails verification', async () => {
    const { handler } = makeHandler(rejectingVerifier);
    const res = await handler(
      event({ method: 'GET', path: '/-/api/v1/links', query: { org_id: 'org_test_1' } }),
    );
    expect(res.statusCode).toBe(401);
    expect(body(res).error).toBe('invalid_token');
  });

  it('all responses set Cache-Control: no-store', async () => {
    const { handler } = makeHandler(principalVerifier(READ));
    const res = await handler(
      event({ method: 'GET', path: '/-/api/v1/links', query: { org_id: 'org_test_1' } }),
    );
    expect(res.headers?.['Cache-Control']).toBe('no-store');
  });
});

describe('scope enforcement', () => {
  it('403 creating without links:write', async () => {
    const { handler } = makeHandler(principalVerifier(READ));
    const res = await handler(
      event({
        method: 'POST',
        path: '/-/api/v1/links',
        body: { destination_url: 'https://app.example.com/x', org_id: 'org_test_1' },
      }),
    );
    expect(res.statusCode).toBe(403);
    expect(body(res).error).toBe('insufficient_scope');
  });

  it('403 listing without links:read', async () => {
    const { handler } = makeHandler(principalVerifier(['links:write']));
    const res = await handler(
      event({ method: 'GET', path: '/-/api/v1/links', query: { org_id: 'org_test_1' } }),
    );
    expect(res.statusCode).toBe(403);
  });
});

describe('create', () => {
  it('201 mints a link, stores the normalized destination, records created_by', async () => {
    const { handler, repo } = makeHandler(principalVerifier(WRITE));
    const res = await handler(
      event({
        method: 'POST',
        path: '/-/api/v1/links',
        // No path/trailing slash — normalization should add one.
        body: { destination_url: 'https://app.example.com', org_id: 'org_test_1' },
      }),
    );
    expect(res.statusCode).toBe(201);
    const b = body(res);
    expect(b.slug).toBe('Slug0001');
    expect(b.short_url).toBe('https://uat.example.link/Slug0001');
    expect(b.destination_url).toBe('https://app.example.com/');
    expect(b.org_id).toBe('org_test_1');
    expect(repo.items.get('Slug0001')?.created_by).toBe('client_abc');
  });

  it('200 and the same slug on idempotent reuse', async () => {
    const { handler } = makeHandler(principalVerifier(WRITE));
    const req = event({
      method: 'POST',
      path: '/-/api/v1/links',
      body: { destination_url: 'https://app.example.com/a', org_id: 'org_test_1' },
    });
    const first = await handler(req);
    const second = await handler(req);
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(200);
    expect(body(second).slug).toBe(body(first).slug);
  });

  it('422 with a machine-readable reason for a disallowed destination — URL never echoed', async () => {
    const { handler } = makeHandler(principalVerifier(WRITE));
    const res = await handler(
      event({
        method: 'POST',
        path: '/-/api/v1/links',
        body: { destination_url: 'http://evil.example.net/x', org_id: 'org_test_1' },
      }),
    );
    expect(res.statusCode).toBe(422);
    const b = body(res);
    expect(b.error).toBe('destination_not_allowed');
    expect(b.reason).toBe('scheme_not_https');
    expect(res.body ?? '').not.toContain('evil.example.net');
  });

  it('422 for a userinfo open-redirect trick', async () => {
    const { handler } = makeHandler(principalVerifier(WRITE));
    const res = await handler(
      event({
        method: 'POST',
        path: '/-/api/v1/links',
        body: {
          destination_url: 'https://app.example.com@evil.example.net/',
          org_id: 'org_test_1',
        },
      }),
    );
    expect(res.statusCode).toBe(422);
    expect(body(res).reason).toBe('userinfo_present');
  });

  it('400 for missing/invalid body fields', async () => {
    const { handler } = makeHandler(principalVerifier(WRITE));
    const missingDest = await handler(
      event({ method: 'POST', path: '/-/api/v1/links', body: { org_id: 'org_test_1' } }),
    );
    expect(missingDest.statusCode).toBe(400);
    expect(body(missingDest).error).toBe('invalid_destination_url');

    const missingOrg = await handler(
      event({
        method: 'POST',
        path: '/-/api/v1/links',
        body: { destination_url: 'https://app.example.com/x' },
      }),
    );
    expect(missingOrg.statusCode).toBe(400);

    const missingBody = await handler(event({ method: 'POST', path: '/-/api/v1/links' }));
    expect(missingBody.statusCode).toBe(400);
    expect(body(missingBody).error).toBe('missing_body');
  });

  it('422 for an expiry in the past, 400 for an unparseable expiry', async () => {
    const { handler } = makeHandler(principalVerifier(WRITE));
    const past = await handler(
      event({
        method: 'POST',
        path: '/-/api/v1/links',
        body: {
          destination_url: 'https://app.example.com/x',
          org_id: 'org_test_1',
          expires_at: '2020-01-01T00:00:00Z',
        },
      }),
    );
    expect(past.statusCode).toBe(422);
    expect(body(past).error).toBe('expiry_in_past');

    const bad = await handler(
      event({
        method: 'POST',
        path: '/-/api/v1/links',
        body: {
          destination_url: 'https://app.example.com/x',
          org_id: 'org_test_1',
          expires_at: 'not-a-date',
        },
      }),
    );
    expect(bad.statusCode).toBe(400);
    expect(body(bad).error).toBe('invalid_expires_at');
  });

  it('422 for an expiry too far in the future', async () => {
    const { handler } = makeHandler(principalVerifier(WRITE));
    const res = await handler(
      event({
        method: 'POST',
        path: '/-/api/v1/links',
        body: {
          destination_url: 'https://app.example.com/x',
          org_id: 'org_test_1',
          expires_at: '9999-01-01T00:00:00Z',
        },
      }),
    );
    expect(res.statusCode).toBe(422);
    expect(body(res).error).toBe('expiry_too_far');
  });
});

describe('get', () => {
  it('200 returns the detail view for an existing link', async () => {
    const { handler, repo } = makeHandler(principalVerifier(WRITE));
    await handler(
      event({
        method: 'POST',
        path: '/-/api/v1/links',
        body: { destination_url: 'https://app.example.com/x', org_id: 'org_test_1' },
      }),
    );
    const slug = [...repo.items.keys()][0]!;
    const res = await handler(event({ method: 'GET', path: `/-/api/v1/links/${slug}` }));
    expect(res.statusCode).toBe(200);
    const b = body(res);
    expect(b.slug).toBe(slug);
    expect(b.status).toBe('active');
    expect(b.click_count).toBe(0);
    expect(b).not.toHaveProperty('active_reuse_key'); // internal attribute not exposed
  });

  it('404 for a missing slug and for a malformed slug', async () => {
    const { handler } = makeHandler(principalVerifier(READ));
    expect(
      (await handler(event({ method: 'GET', path: '/-/api/v1/links/Missing1' }))).statusCode,
    ).toBe(404);
    expect(
      (await handler(event({ method: 'GET', path: '/-/api/v1/links/bad-slug' }))).statusCode,
    ).toBe(404);
  });
});

describe('list', () => {
  it('400 when org_id is missing (no unscoped listing)', async () => {
    const { handler } = makeHandler(principalVerifier(READ));
    const res = await handler(event({ method: 'GET', path: '/-/api/v1/links' }));
    expect(res.statusCode).toBe(400);
    expect(body(res).error).toBe('org_id_required');
  });

  it('200 returns only the requested org’s links', async () => {
    const { handler } = makeHandler(principalVerifier(WRITE));
    await handler(
      event({
        method: 'POST',
        path: '/-/api/v1/links',
        body: { destination_url: 'https://app.example.com/1', org_id: 'org_test_1' },
      }),
    );
    await handler(
      event({
        method: 'POST',
        path: '/-/api/v1/links',
        body: { destination_url: 'https://app.example.com/2', org_id: 'org_test_2' },
      }),
    );
    const res = await handler(
      event({ method: 'GET', path: '/-/api/v1/links', query: { org_id: 'org_test_1' } }),
    );
    expect(res.statusCode).toBe(200);
    const items = body(res).items as Array<{ org_id: string }>;
    expect(items).toHaveLength(1);
    expect(items[0]?.org_id).toBe('org_test_1');
  });

  it('400 for an invalid limit', async () => {
    const { handler } = makeHandler(principalVerifier(READ));
    const res = await handler(
      event({
        method: 'GET',
        path: '/-/api/v1/links',
        query: { org_id: 'org_test_1', limit: '0' },
      }),
    );
    expect(res.statusCode).toBe(400);
    expect(body(res).error).toBe('invalid_limit');
  });

  it('maps an invalid cursor to 400', async () => {
    const repo = makeFakeRepo();
    repo.listByOrg = () => Promise.reject(new InvalidCursorError());
    const { handler } = makeHandler(principalVerifier(READ), repo);
    const res = await handler(
      event({
        method: 'GET',
        path: '/-/api/v1/links',
        query: { org_id: 'org_test_1', cursor: 'garbage' },
      }),
    );
    expect(res.statusCode).toBe(400);
    expect(body(res).error).toBe('invalid_cursor');
  });
});

describe('disable', () => {
  it('200 disables an existing link', async () => {
    const { handler, repo } = makeHandler(principalVerifier(WRITE));
    await handler(
      event({
        method: 'POST',
        path: '/-/api/v1/links',
        body: { destination_url: 'https://app.example.com/x', org_id: 'org_test_1' },
      }),
    );
    const slug = [...repo.items.keys()][0]!;
    const res = await handler(event({ method: 'POST', path: `/-/api/v1/links/${slug}/disable` }));
    expect(res.statusCode).toBe(200);
    expect(body(res).status).toBe('disabled');
  });

  it('404 disabling a missing link', async () => {
    const { handler } = makeHandler(principalVerifier(WRITE));
    const res = await handler(event({ method: 'POST', path: '/-/api/v1/links/Missing1/disable' }));
    expect(res.statusCode).toBe(404);
  });
});

describe('routing', () => {
  it('405 for an unsupported method on a known resource', async () => {
    const { handler } = makeHandler(principalVerifier(WRITE));
    const res = await handler(event({ method: 'PUT', path: '/-/api/v1/links' }));
    expect(res.statusCode).toBe(405);
  });

  it('404 for an unknown path under the base', async () => {
    const { handler } = makeHandler(principalVerifier(WRITE));
    const res = await handler(event({ method: 'GET', path: '/-/api/v1/widgets' }));
    expect(res.statusCode).toBe(404);
  });
});
