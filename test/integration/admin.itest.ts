/**
 * Integration test: admin API over the real repository (DynamoDB Local) with a
 * real jose JWT verifier backed by a LOCAL JWKS (locally generated key pair —
 * signature validation is exercised, not bypassed). Synthetic data only.
 */

import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type KeyLike } from 'jose';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createJwtVerifier } from '../../src/auth/jwt.js';
import { createLinkRepository, type LinkRepository } from '../../src/data/repository.js';
import { createAdminHandler } from '../../src/handlers/admin.js';
import type { Logger } from '../../src/lib/logger.js';
import {
  ACTIVE_REUSE_INDEX_NAME,
  createTestTable,
  deleteTestTable,
  makeTestClient,
  ORG_INDEX_NAME,
  TEST_TABLE_NAME,
} from './table.js';

const ISSUER = 'https://uat-tenant.example.auth0.com/';
const AUDIENCE = 'https://uat.example.link/-/api';
const KID = 'test-key-1';
const silentLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };

let client: DynamoDBClient;
let repo: LinkRepository;
let handler: ReturnType<typeof createAdminHandler>;
let signingKey: KeyLike;

async function token(scope: string): Promise<string> {
  return new SignJWT({ azp: 'client_abc', scope })
    .setProtectedHeader({ alg: 'RS256', kid: KID })
    .setIssuedAt()
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setExpirationTime(Math.floor(Date.now() / 1000) + 3600)
    .sign(signingKey);
}

function event(opts: {
  method: string;
  path: string;
  bearer?: string;
  body?: unknown;
  query?: Record<string, string>;
}): APIGatewayProxyEventV2 {
  return {
    version: '2.0',
    routeKey: `${opts.method} ${opts.path}`,
    rawPath: opts.path,
    rawQueryString: '',
    headers: opts.bearer !== undefined ? { authorization: `Bearer ${opts.bearer}` } : {},
    queryStringParameters: opts.query,
    requestContext: { http: { method: opts.method, sourceIp: '203.0.113.7', path: opts.path } },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    isBase64Encoded: false,
  } as unknown as APIGatewayProxyEventV2;
}

const parse = (res: { body?: string | undefined }): Record<string, unknown> =>
  JSON.parse(res.body ?? '{}') as Record<string, unknown>;

beforeAll(async () => {
  client = makeTestClient();
  repo = createLinkRepository({
    client,
    tableName: TEST_TABLE_NAME,
    orgIndexName: ORG_INDEX_NAME,
    activeReuseIndexName: ACTIVE_REUSE_INDEX_NAME,
  });

  const pair = await generateKeyPair('RS256');
  signingKey = pair.privateKey;
  const jwk = await exportJWK(pair.publicKey);
  const jwks = createLocalJWKSet({ keys: [{ ...jwk, kid: KID, alg: 'RS256', use: 'sig' }] });
  const verifyJwt = createJwtVerifier({ issuer: ISSUER, audience: AUDIENCE, jwks });

  handler = createAdminHandler({
    repo,
    verifyJwt,
    allowlist: ['app.example.com'],
    shortDomain: 'uat.example.link',
    logger: silentLogger,
  });
});

afterAll(() => {
  client.destroy();
});

beforeEach(async () => {
  await deleteTestTable(client);
  await createTestTable(client);
});

describe('admin API end-to-end', () => {
  it('rejects an unauthenticated request', async () => {
    const res = await handler(
      event({ method: 'GET', path: '/-/api/v1/links', query: { org_id: 'org_test_1' } }),
    );
    expect(res.statusCode).toBe(401);
  });

  it('runs the full create → get → list → disable lifecycle', async () => {
    const write = await token('links:read links:write');

    const created = await handler(
      event({
        method: 'POST',
        path: '/-/api/v1/links',
        bearer: write,
        body: { destination_url: 'https://app.example.com/alerts/1', org_id: 'org_test_1' },
      }),
    );
    expect(created.statusCode).toBe(201);
    const slug = parse(created).slug as string;
    expect(slug).toMatch(/^[A-Za-z0-9]{8}$/);

    const got = await handler(
      event({ method: 'GET', path: `/-/api/v1/links/${slug}`, bearer: write }),
    );
    expect(got.statusCode).toBe(200);
    expect(parse(got).destination_url).toBe('https://app.example.com/alerts/1');

    const listed = await handler(
      event({
        method: 'GET',
        path: '/-/api/v1/links',
        bearer: write,
        query: { org_id: 'org_test_1' },
      }),
    );
    expect(listed.statusCode).toBe(200);
    expect((parse(listed).items as unknown[]).length).toBe(1);

    const disabled = await handler(
      event({ method: 'POST', path: `/-/api/v1/links/${slug}/disable`, bearer: write }),
    );
    expect(disabled.statusCode).toBe(200);
    expect(parse(disabled).status).toBe('disabled');

    // After disable, the same destination is no longer reused → a new slug.
    const recreated = await handler(
      event({
        method: 'POST',
        path: '/-/api/v1/links',
        bearer: write,
        body: { destination_url: 'https://app.example.com/alerts/1', org_id: 'org_test_1' },
      }),
    );
    expect(recreated.statusCode).toBe(201);
    expect(parse(recreated).slug).not.toBe(slug);
  });

  it('enforces the allowlist against a real create (422, URL not leaked)', async () => {
    const write = await token('links:write links:read');
    const res = await handler(
      event({
        method: 'POST',
        path: '/-/api/v1/links',
        bearer: write,
        body: {
          destination_url: 'https://app.example.com.evil.example.net/x',
          org_id: 'org_test_1',
        },
      }),
    );
    expect(res.statusCode).toBe(422);
    expect(res.body ?? '').not.toContain('evil.example.net');
  });
});
