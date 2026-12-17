/**
 * Integration tests for the link repository against DynamoDB Local.
 *
 * Requires a DynamoDB Local endpoint (DYNAMODB_ENDPOINT, default
 * http://localhost:8000). Run with: `npm run test:integration`.
 * Synthetic data only — org_test_* IDs and example.com destinations.
 */

import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  createLinkRepository,
  isExpired,
  LinkNotFoundError,
  type LinkRepository,
} from '../../src/data/repository.js';
import {
  ACTIVE_REUSE_INDEX_NAME,
  createTestTable,
  deleteTestTable,
  makeTestClient,
  ORG_INDEX_NAME,
  TEST_TABLE_NAME,
} from './table.js';

let client: DynamoDBClient;

/** Sequential, valid 8-char slugs for deterministic assertions. */
let slugCounter = 0;
function nextSlug(): string {
  slugCounter += 1;
  return `SLUG${String(slugCounter).padStart(4, '0')}`;
}

/** Monotonic clock so created_at sort keys are distinct and ordered. */
let clockTick = 0;
function nextClock(): Date {
  clockTick += 1;
  return new Date(Date.UTC(2026, 6, 1, 0, 0, clockTick));
}

function makeRepo(
  overrides: Partial<Parameters<typeof createLinkRepository>[0]> = {},
): LinkRepository {
  return createLinkRepository({
    client,
    tableName: TEST_TABLE_NAME,
    orgIndexName: ORG_INDEX_NAME,
    activeReuseIndexName: ACTIVE_REUSE_INDEX_NAME,
    generateSlug: nextSlug,
    clock: nextClock,
    ...overrides,
  });
}

beforeAll(() => {
  client = makeTestClient();
});

afterAll(() => {
  client.destroy();
});

beforeEach(async () => {
  slugCounter = 0;
  clockTick = 0;
  await deleteTestTable(client);
  await createTestTable(client);
});

describe('create + get', () => {
  it('mints an active link and reads it back', async () => {
    const repo = makeRepo();
    const { item, reused } = await repo.create({
      destinationUrl: 'https://app.example.com/alerts/1',
      orgId: 'org_test_1',
      createdBy: 'client_abc',
    });
    expect(reused).toBe(false);
    expect(item.status).toBe('active');
    expect(item.click_count).toBe(0);

    const fetched = await repo.get(item.slug);
    expect(fetched).not.toBeNull();
    expect(fetched?.destination_url).toBe('https://app.example.com/alerts/1');
    expect(fetched?.org_id).toBe('org_test_1');
  });

  it('returns null for an unknown slug', async () => {
    const repo = makeRepo();
    expect(await repo.get('unknown0')).toBeNull();
  });

  it('retries past a real slug collision', async () => {
    const repo = makeRepo({ generateSlug: () => 'DUP00001' });
    await repo.create({
      destinationUrl: 'https://app.example.com/a',
      orgId: 'org_test_1',
      createdBy: 'client_abc',
      reuseExisting: false,
    });

    // Next generator collides once on DUP00001, then yields DUP00002.
    let n = 0;
    const collidingRepo = makeRepo({
      generateSlug: () => (n++ === 0 ? 'DUP00001' : 'DUP00002'),
    });
    const { item, reused } = await collidingRepo.create({
      destinationUrl: 'https://app.example.com/b',
      orgId: 'org_test_1',
      createdBy: 'client_abc',
      reuseExisting: false,
    });
    expect(reused).toBe(false);
    expect(item.slug).toBe('DUP00002');
  });
});

describe('reuse semantics ((org_id, destination_url))', () => {
  it('reuses an existing active link for the same org + destination', async () => {
    const repo = makeRepo();
    const first = await repo.create({
      destinationUrl: 'https://app.example.com/same',
      orgId: 'org_test_1',
      createdBy: 'client_abc',
    });
    const second = await repo.create({
      destinationUrl: 'https://app.example.com/same',
      orgId: 'org_test_1',
      createdBy: 'client_abc',
    });
    expect(second.reused).toBe(true);
    expect(second.item.slug).toBe(first.item.slug);
  });

  it('mints a new link for a different destination', async () => {
    const repo = makeRepo();
    const first = await repo.create({
      destinationUrl: 'https://app.example.com/one',
      orgId: 'org_test_1',
      createdBy: 'client_abc',
    });
    const second = await repo.create({
      destinationUrl: 'https://app.example.com/two',
      orgId: 'org_test_1',
      createdBy: 'client_abc',
    });
    expect(second.reused).toBe(false);
    expect(second.item.slug).not.toBe(first.item.slug);
  });

  it('does not reuse when reuseExisting is false', async () => {
    const repo = makeRepo();
    const first = await repo.create({
      destinationUrl: 'https://app.example.com/same',
      orgId: 'org_test_1',
      createdBy: 'client_abc',
    });
    const second = await repo.create({
      destinationUrl: 'https://app.example.com/same',
      orgId: 'org_test_1',
      createdBy: 'client_abc',
      reuseExisting: false,
    });
    expect(second.reused).toBe(false);
    expect(second.item.slug).not.toBe(first.item.slug);
  });

  it('does not reuse a disabled link', async () => {
    const repo = makeRepo();
    const first = await repo.create({
      destinationUrl: 'https://app.example.com/same',
      orgId: 'org_test_1',
      createdBy: 'client_abc',
    });
    await repo.disable(first.item.slug);
    const second = await repo.create({
      destinationUrl: 'https://app.example.com/same',
      orgId: 'org_test_1',
      createdBy: 'client_abc',
    });
    expect(second.reused).toBe(false);
    expect(second.item.slug).not.toBe(first.item.slug);
  });

  it('scopes reuse to the org (a different org never reuses)', async () => {
    const repo = makeRepo();
    const org1 = await repo.create({
      destinationUrl: 'https://app.example.com/shared',
      orgId: 'org_test_1',
      createdBy: 'client_abc',
    });
    const org2 = await repo.create({
      destinationUrl: 'https://app.example.com/shared',
      orgId: 'org_test_2',
      createdBy: 'client_abc',
    });
    expect(org2.reused).toBe(false);
    expect(org2.item.slug).not.toBe(org1.item.slug);
  });
});

describe('disable', () => {
  it('sets status=disabled and is idempotent', async () => {
    const repo = makeRepo();
    const { item } = await repo.create({
      destinationUrl: 'https://app.example.com/d',
      orgId: 'org_test_1',
      createdBy: 'client_abc',
    });
    const disabled = await repo.disable(item.slug);
    expect(disabled.status).toBe('disabled');
    expect((await repo.get(item.slug))?.status).toBe('disabled');

    const again = await repo.disable(item.slug);
    expect(again.status).toBe('disabled');
  });

  it('throws LinkNotFoundError for an unknown slug', async () => {
    const repo = makeRepo();
    await expect(repo.disable('nosuch00')).rejects.toBeInstanceOf(LinkNotFoundError);
  });
});

describe('listByOrg', () => {
  it('lists an org’s links newest-first and excludes other orgs', async () => {
    const repo = makeRepo();
    await repo.create({
      destinationUrl: 'https://app.example.com/1',
      orgId: 'org_test_1',
      createdBy: 'client_abc',
    });
    await repo.create({
      destinationUrl: 'https://app.example.com/2',
      orgId: 'org_test_1',
      createdBy: 'client_abc',
    });
    await repo.create({
      destinationUrl: 'https://app.example.com/other',
      orgId: 'org_test_2',
      createdBy: 'client_abc',
    });

    const page = await repo.listByOrg('org_test_1');
    expect(page.items).toHaveLength(2);
    expect(page.items.every((i) => i.org_id === 'org_test_1')).toBe(true);
    // Newest first: the second-created item sorts ahead of the first.
    expect(page.items[0]?.destination_url).toBe('https://app.example.com/2');
  });

  it('paginates with a limit and opaque cursor', async () => {
    const repo = makeRepo();
    for (let i = 0; i < 3; i++) {
      await repo.create({
        destinationUrl: `https://app.example.com/p${String(i)}`,
        orgId: 'org_test_1',
        createdBy: 'client_abc',
      });
    }
    const page1 = await repo.listByOrg('org_test_1', { limit: 2 });
    expect(page1.items).toHaveLength(2);
    expect(page1.cursor).toBeTypeOf('string');

    const page2 = await repo.listByOrg('org_test_1', { limit: 2, cursor: page1.cursor! });
    expect(page2.items).toHaveLength(1);
    expect(page2.cursor).toBeUndefined();
  });
});

describe('incrementClickCount (best-effort)', () => {
  it('increments the counter for an existing link', async () => {
    const repo = makeRepo();
    const { item } = await repo.create({
      destinationUrl: 'https://app.example.com/c',
      orgId: 'org_test_1',
      createdBy: 'client_abc',
    });
    await repo.incrementClickCount(item.slug);
    await repo.incrementClickCount(item.slug);
    expect((await repo.get(item.slug))?.click_count).toBe(2);
  });

  it('is a no-op for a missing slug and creates no phantom item', async () => {
    const repo = makeRepo();
    await expect(repo.incrementClickCount('ghost000')).resolves.toBeUndefined();
    expect(await repo.get('ghost000')).toBeNull();
  });
});

describe('expiry (read-time)', () => {
  it('stores expires_at_epoch and isExpired reflects it', async () => {
    const repo = makeRepo();
    const past = 1_000_000_000; // 2001
    const { item } = await repo.create({
      destinationUrl: 'https://app.example.com/e',
      orgId: 'org_test_1',
      createdBy: 'client_abc',
      expiresAtEpoch: past,
    });
    const fetched = await repo.get(item.slug);
    expect(fetched?.expires_at_epoch).toBe(past);
    expect(isExpired(fetched!, 1_751_328_000)).toBe(true);
  });
});
