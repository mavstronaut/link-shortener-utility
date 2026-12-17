/**
 * Data layer for the `short_links` table (SPEC.md §4.2, §5, §7).
 *
 * A thin, injectable repository over a DynamoDB DocumentClient. The client,
 * table/index names, slug generator, and clock are all injected so the layer is
 * unit-testable with a mocked client and integration-testable against DynamoDB
 * Local — no ambient configuration, no hidden singletons.
 */

import { ConditionalCheckFailedException, type DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { generateSlug as defaultGenerateSlug } from '../lib/slug.js';
import type { CreateLinkInput, CreateLinkResult, LinkItem, ListPage, LinkStatus } from './types.js';

/** Thrown when a slug lookup/mutation targets a link that does not exist. */
export class LinkNotFoundError extends Error {
  constructor(slug: string) {
    // Note: slug is not sensitive (non-semantic, carries no tenant info).
    super(`link not found: ${slug}`);
    this.name = 'LinkNotFoundError';
  }
}

/** Thrown when slug generation kept colliding past the retry budget. */
export class SlugCollisionError extends Error {
  constructor() {
    super('failed to mint a unique slug after retries');
    this.name = 'SlugCollisionError';
  }
}

/** Thrown when a pagination cursor is malformed or does not belong to the org. */
export class InvalidCursorError extends Error {
  constructor() {
    super('invalid pagination cursor');
    this.name = 'InvalidCursorError';
  }
}

/**
 * Separator for the composite active-reuse key. A NUL byte cannot appear in a
 * normalized `URL.href` (control chars are percent-encoded) and is not expected
 * in an opaque org_id, so `org_id + SEP + href` is unambiguous. Reuse is an
 * optimization, not a trust boundary, so this is belt-and-braces regardless.
 */
const REUSE_KEY_SEP = '\u0000';

function buildReuseKey(orgId: string, destinationUrl: string): string {
  return `${orgId}${REUSE_KEY_SEP}${destinationUrl}`;
}

export interface LinkRepositoryConfig {
  client: DynamoDBClient | DynamoDBDocumentClient;
  tableName: string;
  /** Name of the `org_id` (PK) + `created_at` (SK) GSI, for per-org listing. */
  orgIndexName: string;
  /**
   * Name of the sparse GSI keyed on `active_reuse_key` (HASH), for exact-match
   * reuse lookup of the active link for an (org_id, destination_url) pair.
   */
  activeReuseIndexName: string;
  /** Injectable for collision testing; defaults to the CSPRNG generator. */
  generateSlug?: () => string;
  /** Injectable clock for deterministic tests. */
  clock?: () => Date;
  /** Conditional-put collision retry budget (SPEC.md §4.2). */
  maxCollisionRetries?: number;
}

const ACTIVE: LinkStatus = 'active';
const DISABLED: LinkStatus = 'disabled';

export interface LinkRepository {
  create(input: CreateLinkInput): Promise<CreateLinkResult>;
  get(slug: string): Promise<LinkItem | null>;
  listByOrg(orgId: string, opts?: { limit?: number; cursor?: string }): Promise<ListPage>;
  disable(slug: string): Promise<LinkItem>;
  /** Best-effort click increment; no-op if the link no longer exists. */
  incrementClickCount(slug: string): Promise<void>;
}

/** True iff the item is expired relative to `nowEpochSeconds` (read-time enforcement). */
export function isExpired(
  item: Pick<LinkItem, 'expires_at_epoch'>,
  nowEpochSeconds: number,
): boolean {
  return item.expires_at_epoch !== undefined && item.expires_at_epoch <= nowEpochSeconds;
}

function isDocumentClient(
  client: DynamoDBClient | DynamoDBDocumentClient,
): client is DynamoDBDocumentClient {
  return client instanceof DynamoDBDocumentClient;
}

function encodeCursor(key: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(key), 'utf8').toString('base64url');
}

/**
 * Decode + validate a pagination cursor. A cursor is only ever handed back to
 * the same org that produced it: we require the decoded key to carry the
 * expected string attributes and an `org_id` matching the requesting org, so a
 * forged/garbage cursor produces a clean `InvalidCursorError` (mapped to a 400)
 * instead of leaking a raw DynamoDB ValidationException (SPEC.md §6.4). Note the
 * key-condition on `listByOrg` already prevents any cross-org read regardless.
 */
function decodeCursor(cursor: string, orgId: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw new InvalidCursorError();
  }
  if (parsed === null || typeof parsed !== 'object') throw new InvalidCursorError();
  const rec = parsed as Record<string, unknown>;
  if (typeof rec.slug !== 'string' || typeof rec.created_at !== 'string' || rec.org_id !== orgId) {
    throw new InvalidCursorError();
  }
  return rec;
}

export function createLinkRepository(config: LinkRepositoryConfig): LinkRepository {
  const doc = isDocumentClient(config.client)
    ? config.client
    : DynamoDBDocumentClient.from(config.client, {
        marshallOptions: { removeUndefinedValues: true },
      });
  const tableName = config.tableName;
  const orgIndexName = config.orgIndexName;
  const activeReuseIndexName = config.activeReuseIndexName;
  const generateSlug = config.generateSlug ?? defaultGenerateSlug;
  const clock = config.clock ?? (() => new Date());
  const maxCollisionRetries = config.maxCollisionRetries ?? 3;

  /**
   * Exact-match reuse lookup on the sparse active-reuse GSI. Because
   * `active_reuse_key` is present only while a link is active and is an exact
   * composite of (org_id, destination_url), this is a single-partition equality
   * query — no FilterExpression, so it is immune to the scan-then-filter
   * pagination hazard where a match past the first page boundary is missed and
   * a duplicate active link gets minted.
   */
  async function findActiveByDestination(
    orgId: string,
    destinationUrl: string,
  ): Promise<LinkItem | null> {
    const res = await doc.send(
      new QueryCommand({
        TableName: tableName,
        IndexName: activeReuseIndexName,
        KeyConditionExpression: 'active_reuse_key = :k',
        ExpressionAttributeValues: { ':k': buildReuseKey(orgId, destinationUrl) },
        Limit: 1,
      }),
    );
    return (res.Items as LinkItem[] | undefined)?.[0] ?? null;
  }

  async function create(input: CreateLinkInput): Promise<CreateLinkResult> {
    const reuseExisting = input.reuseExisting ?? true;
    if (reuseExisting) {
      const existing = await findActiveByDestination(input.orgId, input.destinationUrl);
      if (existing) return { item: existing, reused: true };
    }

    const createdAt = clock().toISOString();
    for (let attempt = 0; attempt <= maxCollisionRetries; attempt++) {
      const slug = generateSlug();
      const item: LinkItem = {
        slug,
        destination_url: input.destinationUrl,
        org_id: input.orgId,
        status: ACTIVE,
        created_at: createdAt,
        created_by: input.createdBy,
        click_count: 0,
        // Present only on active links → backs the sparse reuse index.
        active_reuse_key: buildReuseKey(input.orgId, input.destinationUrl),
        ...(input.description !== undefined ? { description: input.description } : {}),
        ...(input.expiresAtEpoch !== undefined ? { expires_at_epoch: input.expiresAtEpoch } : {}),
      };
      try {
        await doc.send(
          new PutCommand({
            TableName: tableName,
            Item: item,
            ConditionExpression: 'attribute_not_exists(slug)',
          }),
        );
        return { item, reused: false };
      } catch (err) {
        if (err instanceof ConditionalCheckFailedException) continue; // collision → regenerate
        throw err;
      }
    }
    throw new SlugCollisionError();
  }

  async function get(slug: string): Promise<LinkItem | null> {
    const res = await doc.send(new GetCommand({ TableName: tableName, Key: { slug } }));
    return (res.Item as LinkItem | undefined) ?? null;
  }

  async function listByOrg(
    orgId: string,
    opts: { limit?: number; cursor?: string } = {},
  ): Promise<ListPage> {
    const res = await doc.send(
      new QueryCommand({
        TableName: tableName,
        IndexName: orgIndexName,
        KeyConditionExpression: 'org_id = :org',
        ExpressionAttributeValues: { ':org': orgId },
        ScanIndexForward: false, // newest first
        ...(opts.limit !== undefined ? { Limit: opts.limit } : {}),
        ...(opts.cursor ? { ExclusiveStartKey: decodeCursor(opts.cursor, orgId) } : {}),
      }),
    );
    const items = (res.Items as LinkItem[] | undefined) ?? [];
    return {
      items,
      ...(res.LastEvaluatedKey ? { cursor: encodeCursor(res.LastEvaluatedKey) } : {}),
    };
  }

  async function disable(slug: string): Promise<LinkItem> {
    try {
      const res = await doc.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { slug },
          // Removing active_reuse_key drops the link from the sparse reuse index
          // so a disabled link is never returned as a reuse candidate.
          UpdateExpression: 'SET #status = :disabled REMOVE active_reuse_key',
          ConditionExpression: 'attribute_exists(slug)',
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':disabled': DISABLED },
          ReturnValues: 'ALL_NEW',
        }),
      );
      return res.Attributes as LinkItem;
    } catch (err) {
      if (err instanceof ConditionalCheckFailedException) throw new LinkNotFoundError(slug);
      throw err;
    }
  }

  async function incrementClickCount(slug: string): Promise<void> {
    try {
      await doc.send(
        new UpdateCommand({
          TableName: tableName,
          Key: { slug },
          UpdateExpression: 'ADD click_count :one',
          ConditionExpression: 'attribute_exists(slug)',
          ExpressionAttributeValues: { ':one': 1 },
        }),
      );
    } catch (err) {
      // Best-effort (SPEC.md §7): a link deleted/expired out between read and
      // increment is expected and ignored. Unexpected errors propagate so the
      // caller can log them (best-effort, bounded wait on the redirect hot path).
      if (err instanceof ConditionalCheckFailedException) return;
      throw err;
    }
  }

  return { create, get, listByOrg, disable, incrementClickCount };
}
