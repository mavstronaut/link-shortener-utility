/**
 * Test-only DynamoDB table provisioning for integration tests.
 *
 * Mirrors the `short_links` schema in SPEC.md §5.1 (the production table is
 * created by Terraform in build step 7 — this helper exists purely so
 * integration tests can run against DynamoDB Local). TTL is not configured
 * here: DynamoDB Local does not enforce TTL, and expiry is enforced at read
 * time regardless (SPEC.md §5.1).
 */

import {
  CreateTableCommand,
  DeleteTableCommand,
  DynamoDBClient,
  waitUntilTableExists,
  waitUntilTableNotExists,
} from '@aws-sdk/client-dynamodb';

export const TEST_TABLE_NAME = 'short_links_test';
export const ORG_INDEX_NAME = 'org_id-index';
export const ACTIVE_REUSE_INDEX_NAME = 'active-reuse-index';

export function makeTestClient(): DynamoDBClient {
  return new DynamoDBClient({
    region: 'us-east-1',
    endpoint: process.env.DYNAMODB_ENDPOINT ?? 'http://localhost:8000',
    // DynamoDB Local ignores credentials but the SDK requires them to be set.
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  });
}

export async function createTestTable(client: DynamoDBClient): Promise<void> {
  await client.send(
    new CreateTableCommand({
      TableName: TEST_TABLE_NAME,
      BillingMode: 'PAY_PER_REQUEST',
      AttributeDefinitions: [
        { AttributeName: 'slug', AttributeType: 'S' },
        { AttributeName: 'org_id', AttributeType: 'S' },
        { AttributeName: 'created_at', AttributeType: 'S' },
        { AttributeName: 'active_reuse_key', AttributeType: 'S' },
      ],
      KeySchema: [{ AttributeName: 'slug', KeyType: 'HASH' }],
      GlobalSecondaryIndexes: [
        {
          IndexName: ORG_INDEX_NAME,
          KeySchema: [
            { AttributeName: 'org_id', KeyType: 'HASH' },
            { AttributeName: 'created_at', KeyType: 'RANGE' },
          ],
          Projection: { ProjectionType: 'ALL' },
        },
        {
          // Sparse: only active links carry active_reuse_key, so this index
          // holds exactly the reuse candidates. Enables exact-match reuse lookup.
          IndexName: ACTIVE_REUSE_INDEX_NAME,
          KeySchema: [{ AttributeName: 'active_reuse_key', KeyType: 'HASH' }],
          Projection: { ProjectionType: 'ALL' },
        },
      ],
    }),
  );
  await waitUntilTableExists({ client, maxWaitTime: 30 }, { TableName: TEST_TABLE_NAME });
}

export async function deleteTestTable(client: DynamoDBClient): Promise<void> {
  try {
    await client.send(new DeleteTableCommand({ TableName: TEST_TABLE_NAME }));
    await waitUntilTableNotExists({ client, maxWaitTime: 30 }, { TableName: TEST_TABLE_NAME });
  } catch {
    // Table may not exist yet; ignore.
  }
}
