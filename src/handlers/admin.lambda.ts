/**
 * Lambda entrypoint for the internal admin API.
 *
 * All configuration comes from the environment (populated from SSM by the IaC),
 * with NO defaults for the Auth0 tenant (issuer/audience/JWKS) — three tenants
 * exist and none may be defaulted (SPEC.md §6.2, D-8). The admin role is granted
 * GetItem + PutItem + UpdateItem on the table and Query on the org_id-index and
 * active-reuse-index (SPEC.md §6.3, DECISIONS.md B-5).
 */

import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { createJwtVerifier, createRemoteJwks } from '../auth/jwt.js';
import { createLinkRepository } from '../data/repository.js';
import { createLogger } from '../lib/logger.js';
import { createAdminHandler } from './admin.js';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') {
    throw new Error(`missing required environment variable: ${name}`);
  }
  return value;
}

/** Parse the allowlist from a comma/whitespace-separated env value. */
function parseAllowlist(raw: string): string[] {
  const entries = raw
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (entries.length === 0) throw new Error('ALLOWLIST must contain at least one host');
  return entries;
}

const tableName = requireEnv('TABLE_NAME');
const orgIndexName = requireEnv('ORG_INDEX_NAME');
const activeReuseIndexName = requireEnv('ACTIVE_REUSE_INDEX_NAME');
const shortDomain = requireEnv('SHORT_DOMAIN');
const allowlist = parseAllowlist(requireEnv('ALLOWLIST'));

const issuer = requireEnv('AUTH0_ISSUER');
const audience = requireEnv('AUTH0_AUDIENCE');
const jwksUri = requireEnv('AUTH0_JWKS_URI');
const environment = process.env.ENVIRONMENT ?? 'unknown';

const dynamo = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
  marshallOptions: { removeUndefinedValues: true },
});

const repo = createLinkRepository({
  client: dynamo,
  tableName,
  orgIndexName,
  activeReuseIndexName,
});
const verifyJwt = createJwtVerifier({ issuer, audience, jwks: createRemoteJwks(jwksUri) });
const logger = createLogger({ service: 'shortlink', env: environment });

export const handler = createAdminHandler({ repo, verifyJwt, allowlist, shortDomain, logger });
