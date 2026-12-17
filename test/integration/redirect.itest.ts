/**
 * Integration test: redirect handler over the real repository + DynamoDB Local.
 * Uses a no-op event publisher (EventBridge is not available locally) and a
 * silent logger. Synthetic data only.
 */

import type { APIGatewayProxyEventV2 } from 'aws-lambda';
import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLinkRepository, type LinkRepository } from '../../src/data/repository.js';
import { createRedirectHandler } from '../../src/handlers/redirect.js';
import type { Logger } from '../../src/lib/logger.js';
import { createNoopPublisher } from '../../src/services/events.js';
import {
  ACTIVE_REUSE_INDEX_NAME,
  createTestTable,
  deleteTestTable,
  makeTestClient,
  ORG_INDEX_NAME,
  TEST_TABLE_NAME,
} from './table.js';

const NOW = new Date('2026-07-01T00:00:00.000Z');
const silentLogger: Logger = { info: () => {}, warn: () => {}, error: () => {} };

let client: DynamoDBClient;
let repo: LinkRepository;
let handler: ReturnType<typeof createRedirectHandler>;

function event(slug: string, method = 'GET'): APIGatewayProxyEventV2 {
  return {
    version: '2.0',
    routeKey: `${method} /{slug}`,
    rawPath: `/${slug}`,
    rawQueryString: '',
    headers: { 'user-agent': 'Mozilla/5.0 Chrome/120 Safari/537.36' },
    requestContext: { http: { method, sourceIp: '203.0.113.7', path: `/${slug}` } },
    pathParameters: { slug },
    isBase64Encoded: false,
  } as unknown as APIGatewayProxyEventV2;
}

async function seed(
  slug: string,
  overrides: { status?: 'disabled'; expiresAtEpoch?: number } = {},
) {
  const created = await repo.create({
    destinationUrl: `https://app.example.com/${slug}`,
    orgId: 'org_test_1',
    createdBy: 'client_abc',
    reuseExisting: false,
    ...(overrides.expiresAtEpoch !== undefined ? { expiresAtEpoch: overrides.expiresAtEpoch } : {}),
  });
  if (overrides.status === 'disabled') await repo.disable(created.item.slug);
  return created.item.slug;
}

beforeAll(() => {
  client = makeTestClient();
  repo = createLinkRepository({
    client,
    tableName: TEST_TABLE_NAME,
    orgIndexName: ORG_INDEX_NAME,
    activeReuseIndexName: ACTIVE_REUSE_INDEX_NAME,
    generateSlug: () => 'Seed0001',
    clock: () => NOW,
  });
  handler = createRedirectHandler({
    repo,
    publisher: createNoopPublisher(),
    logger: silentLogger,
    now: () => NOW,
  });
});

afterAll(() => {
  client.destroy();
});

beforeEach(async () => {
  await deleteTestTable(client);
  await createTestTable(client);
});

describe('redirect handler over DynamoDB Local', () => {
  it('302s an active link to its stored destination', async () => {
    const slug = await seed('Seed0001');
    const res = await handler(event(slug));
    expect(res.statusCode).toBe(302);
    expect(res.headers?.Location).toBe(`https://app.example.com/${slug}`);
    expect(res.headers?.['Cache-Control']).toBe('private, max-age=60');
  });

  it('eventually increments the click counter (best-effort)', async () => {
    const slug = await seed('Seed0001');
    await handler(event(slug));
    // Fire-and-forget: poll until the background UpdateItem lands.
    let count = 0;
    for (let i = 0; i < 20 && count < 1; i++) {
      count = (await repo.get(slug))?.click_count ?? 0;
      if (count < 1) await new Promise((r) => setTimeout(r, 50));
    }
    expect(count).toBe(1);
  });

  it('404s a disabled link', async () => {
    const slug = await seed('Seed0001', { status: 'disabled' });
    expect((await handler(event(slug))).statusCode).toBe(404);
  });

  it('404s an expired link', async () => {
    const slug = await seed('Seed0001', { expiresAtEpoch: 1_000_000_000 });
    expect((await handler(event(slug))).statusCode).toBe(404);
  });

  it('404s a never-created slug', async () => {
    expect((await handler(event('Zzzz9999'))).statusCode).toBe(404);
  });
});
