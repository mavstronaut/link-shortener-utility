/**
 * Unit tests for the link repository using a mocked DynamoDB DocumentClient.
 * These verify command shapes and control flow (conditional put, collision
 * retry, reuse-skips-put, error mapping, cursor handling) without a real DB, so
 * they run in any environment. End-to-end behavior is covered by the DynamoDB
 * Local integration suite (test/integration/repository.itest.ts).
 */

import { ConditionalCheckFailedException, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createLinkRepository,
  InvalidCursorError,
  isExpired,
  LinkNotFoundError,
  SlugCollisionError,
  type LinkRepository,
} from '../src/data/repository.js';

// A real DocumentClient instance whose `send` is intercepted by the mock; the
// repository uses it directly (it is an instanceof DynamoDBDocumentClient).
const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'us-east-1' }));
const ddbMock = mockClient(docClient);

const TABLE = 'short_links_test';
const INDEX = 'org_id-index';
const REUSE_INDEX = 'active-reuse-index';
const FIXED_NOW = new Date('2026-07-01T00:00:00.000Z');

function ccfe(): ConditionalCheckFailedException {
  return new ConditionalCheckFailedException({
    $metadata: {},
    message: 'conditional check failed',
  });
}

function makeRepo(generateSlug: () => string): LinkRepository {
  return createLinkRepository({
    client: docClient,
    tableName: TABLE,
    orgIndexName: INDEX,
    activeReuseIndexName: REUSE_INDEX,
    generateSlug,
    clock: () => FIXED_NOW,
  });
}

beforeEach(() => ddbMock.reset());
afterEach(() => ddbMock.reset());

describe('create', () => {
  it('writes an active item with a conditional put guarding the slug', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    ddbMock.on(PutCommand).resolves({});
    const repo = makeRepo(() => 'AAAAAAAA');

    const result = await repo.create({
      destinationUrl: 'https://app.example.com/x',
      orgId: 'org_test_1',
      createdBy: 'client_abc',
    });

    expect(result.reused).toBe(false);
    expect(result.item.slug).toBe('AAAAAAAA');
    expect(result.item.status).toBe('active');
    expect(result.item.click_count).toBe(0);
    expect(result.item.created_at).toBe(FIXED_NOW.toISOString());

    const put = ddbMock.commandCalls(PutCommand)[0]?.args[0].input;
    expect(put?.TableName).toBe(TABLE);
    expect(put?.ConditionExpression).toBe('attribute_not_exists(slug)');
    // Optional fields absent when not provided (no undefined leakage).
    expect(put?.Item).not.toHaveProperty('description');
    expect(put?.Item).not.toHaveProperty('expires_at_epoch');
    // active_reuse_key is written on create so the link is reuse-discoverable.
    expect(put?.Item?.active_reuse_key).toBe('org_test_1\u0000https://app.example.com/x');
  });

  it('includes optional description and expiry when provided', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    ddbMock.on(PutCommand).resolves({});
    const repo = makeRepo(() => 'BBBBBBBB');

    const result = await repo.create({
      destinationUrl: 'https://app.example.com/y',
      orgId: 'org_test_1',
      createdBy: 'client_abc',
      description: 'zone 42 sms alert',
      expiresAtEpoch: 1893456000,
    });

    expect(result.item.description).toBe('zone 42 sms alert');
    expect(result.item.expires_at_epoch).toBe(1893456000);
  });

  it('regenerates the slug and retries on a conditional-put collision', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    ddbMock.on(PutCommand).rejectsOnce(ccfe()).resolves({});
    let calls = 0;
    const slugs = ['COLLIDE1', 'FRESH123'];
    const repo = makeRepo(() => slugs[calls++]!);

    const result = await repo.create({
      destinationUrl: 'https://app.example.com/z',
      orgId: 'org_test_1',
      createdBy: 'client_abc',
    });

    expect(result.item.slug).toBe('FRESH123');
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(2);
  });

  it('throws SlugCollisionError after exhausting the retry budget', async () => {
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    ddbMock.on(PutCommand).rejects(ccfe());
    const repo = createLinkRepository({
      client: docClient,
      tableName: TABLE,
      orgIndexName: INDEX,
      activeReuseIndexName: REUSE_INDEX,
      generateSlug: () => 'AAAAAAAA',
      clock: () => FIXED_NOW,
      maxCollisionRetries: 2,
    });

    await expect(
      repo.create({
        destinationUrl: 'https://app.example.com/x',
        orgId: 'org_test_1',
        createdBy: 'client_abc',
      }),
    ).rejects.toBeInstanceOf(SlugCollisionError);
    // maxCollisionRetries=2 → 3 attempts total.
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(3);
  });

  it('reuses an existing active link and does not write when reuse is on (default)', async () => {
    ddbMock.on(QueryCommand).resolves({
      Items: [
        {
          slug: 'EXISTING1',
          destination_url: 'https://app.example.com/x',
          org_id: 'org_test_1',
          status: 'active',
          created_at: FIXED_NOW.toISOString(),
          created_by: 'client_abc',
          click_count: 5,
        },
      ],
    });
    const repo = makeRepo(() => 'SHOULDNOT');

    const result = await repo.create({
      destinationUrl: 'https://app.example.com/x',
      orgId: 'org_test_1',
      createdBy: 'client_abc',
    });

    expect(result.reused).toBe(true);
    expect(result.item.slug).toBe('EXISTING1');
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(0);
  });

  it('skips the reuse lookup entirely when reuseExisting is false', async () => {
    ddbMock.on(PutCommand).resolves({});
    const repo = makeRepo(() => 'NEWSLUG1');

    const result = await repo.create({
      destinationUrl: 'https://app.example.com/x',
      orgId: 'org_test_1',
      createdBy: 'client_abc',
      reuseExisting: false,
    });

    expect(result.reused).toBe(false);
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
    expect(ddbMock.commandCalls(PutCommand)).toHaveLength(1);
  });
});

describe('get', () => {
  it('returns null for a missing slug', async () => {
    ddbMock.on(GetCommand).resolves({});
    const repo = makeRepo(() => 'X');
    expect(await repo.get('missing00')).toBeNull();
  });
});

describe('disable', () => {
  it('maps a conditional failure to LinkNotFoundError', async () => {
    ddbMock.on(UpdateCommand).rejects(ccfe());
    const repo = makeRepo(() => 'X');
    await expect(repo.disable('missing00')).rejects.toBeInstanceOf(LinkNotFoundError);
  });

  it('sets status=disabled via a guarded update', async () => {
    ddbMock.on(UpdateCommand).resolves({
      Attributes: {
        slug: 'ABCDEFGH',
        destination_url: 'https://app.example.com/x',
        org_id: 'org_test_1',
        status: 'disabled',
        created_at: FIXED_NOW.toISOString(),
        created_by: 'client_abc',
        click_count: 0,
      },
    });
    const repo = makeRepo(() => 'X');
    const item = await repo.disable('ABCDEFGH');
    expect(item.status).toBe('disabled');
    const upd = ddbMock.commandCalls(UpdateCommand)[0]?.args[0].input;
    expect(upd?.ConditionExpression).toBe('attribute_exists(slug)');
  });
});

describe('incrementClickCount (best-effort)', () => {
  it('does not throw when the link no longer exists', async () => {
    ddbMock.on(UpdateCommand).rejects(ccfe());
    const repo = makeRepo(() => 'X');
    await expect(repo.incrementClickCount('gone0000')).resolves.toBeUndefined();
  });

  it('propagates unexpected errors so the caller can log them', async () => {
    ddbMock.on(UpdateCommand).rejects(new Error('throttled'));
    const repo = makeRepo(() => 'X');
    await expect(repo.incrementClickCount('ABCDEFGH')).rejects.toThrow('throttled');
  });

  it('uses an ADD update guarded by attribute_exists', async () => {
    ddbMock.on(UpdateCommand).resolves({});
    const repo = makeRepo(() => 'X');
    await repo.incrementClickCount('ABCDEFGH');
    const upd = ddbMock.commandCalls(UpdateCommand)[0]?.args[0].input;
    expect(upd?.UpdateExpression).toBe('ADD click_count :one');
    expect(upd?.ConditionExpression).toBe('attribute_exists(slug)');
  });
});

describe('listByOrg pagination', () => {
  it('round-trips an opaque cursor from LastEvaluatedKey', async () => {
    ddbMock.on(QueryCommand).resolvesOnce({
      Items: [],
      LastEvaluatedKey: { slug: 'ABCDEFGH', org_id: 'org_test_1', created_at: 'x' },
    });
    const repo = makeRepo(() => 'X');

    const page1 = await repo.listByOrg('org_test_1', { limit: 1 });
    expect(page1.cursor).toBeTypeOf('string');

    // Feeding the cursor back decodes to an ExclusiveStartKey.
    ddbMock.on(QueryCommand).resolves({ Items: [] });
    await repo.listByOrg('org_test_1', { cursor: page1.cursor! });
    const secondCall = ddbMock.commandCalls(QueryCommand).at(-1)?.args[0].input;
    expect(secondCall?.ExclusiveStartKey).toEqual({
      slug: 'ABCDEFGH',
      org_id: 'org_test_1',
      created_at: 'x',
    });
  });

  it('rejects a malformed cursor', async () => {
    const repo = makeRepo(() => 'X');
    await expect(
      repo.listByOrg('org_test_1', { cursor: '!!!not-base64!!!' }),
    ).rejects.toBeInstanceOf(InvalidCursorError);
  });

  it('rejects a cursor forged for a different org (never issues the query)', async () => {
    const forged = Buffer.from(
      JSON.stringify({ slug: 'ABCDEFGH', org_id: 'org_test_OTHER', created_at: 'x' }),
      'utf8',
    ).toString('base64url');
    const repo = makeRepo(() => 'X');
    await expect(repo.listByOrg('org_test_1', { cursor: forged })).rejects.toBeInstanceOf(
      InvalidCursorError,
    );
    expect(ddbMock.commandCalls(QueryCommand)).toHaveLength(0);
  });

  it('rejects a structurally-wrong cursor (missing keys)', async () => {
    const bad = Buffer.from(JSON.stringify({ foo: 'bar' }), 'utf8').toString('base64url');
    const repo = makeRepo(() => 'X');
    await expect(repo.listByOrg('org_test_1', { cursor: bad })).rejects.toBeInstanceOf(
      InvalidCursorError,
    );
  });
});

describe('isExpired', () => {
  const now = 1_751_328_000; // 2026-07-01T00:00:00Z in epoch seconds
  it('is false when no expiry is set', () => {
    expect(isExpired({}, now)).toBe(false);
  });
  it('is true at or past the expiry instant', () => {
    expect(isExpired({ expires_at_epoch: now }, now)).toBe(true);
    expect(isExpired({ expires_at_epoch: now - 1 }, now)).toBe(true);
  });
  it('is false before the expiry instant', () => {
    expect(isExpired({ expires_at_epoch: now + 1 }, now)).toBe(false);
  });
});
