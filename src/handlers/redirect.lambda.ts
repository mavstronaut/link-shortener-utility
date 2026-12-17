/**
 * Lambda entrypoint for the public redirect handler.
 *
 * Wires real AWS clients from environment configuration (no hardcoded values,
 * no secrets — SPEC.md §6.2) and exposes `handler`. Clients are constructed once
 * per execution environment (module scope) for warm reuse. The redirect role is
 * granted only GetItem + UpdateItem on the table (SPEC.md §6.3), so this path
 * uses only `repo.get` and `repo.incrementClickCount` — never the indexes.
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createLinkRepository } from '../data/repository.js';
import { createLogger } from '../lib/logger.js';
import { createEventBridgePublisher } from '../services/events.js';
import { createRedirectHandler } from './redirect.js';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`missing required environment variable: ${name}`);
  }
  return value;
}

const tableName = requireEnv('TABLE_NAME');
const eventBusName = requireEnv('EVENT_BUS_NAME');
const environment = process.env.ENVIRONMENT ?? 'unknown';

const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});
const eventBridge = new EventBridgeClient({});

const repo = createLinkRepository({
  client: dynamo,
  tableName,
  // The redirect path never queries the indexes; names are supplied for a
  // complete config but are unused here.
  orgIndexName: process.env.ORG_INDEX_NAME ?? '',
  activeReuseIndexName: process.env.ACTIVE_REUSE_INDEX_NAME ?? '',
});

const publisher = createEventBridgePublisher({ client: eventBridge, eventBusName });
const logger = createLogger({ service: 'shortlink', env: environment });

export const handler = createRedirectHandler({ repo, publisher, logger });
