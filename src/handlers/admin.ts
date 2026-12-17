/**
 * Internal admin API (SPEC.md §4.2). Base path `/-/api/v1`.
 *
 *   POST   /-/api/v1/links                  create   (scope links:write)
 *   GET    /-/api/v1/links/{slug}           get      (scope links:read)
 *   GET    /-/api/v1/links?org_id=...        list    (scope links:read)
 *   POST   /-/api/v1/links/{slug}/disable   disable  (scope links:write)
 *
 * Every route requires a valid Auth0 M2M JWT (defense in depth even behind the
 * WAF/network restriction). All responses are `Cache-Control: no-store`. Errors
 * are generic and never echo a rejected destination URL, the token, or internals.
 */

import type {
  APIGatewayProxyEventV2,
  APIGatewayProxyStructuredResultV2,
  Context,
} from 'aws-lambda';
import { hasScope, JwtError, type JwtVerifier, type Principal } from '../auth/jwt.js';
import { InvalidCursorError, LinkNotFoundError, type LinkRepository } from '../data/repository.js';
import type { CreateLinkInput, LinkItem } from '../data/types.js';
import { validateDestination } from '../lib/allowlist.js';
import { createLogger, type Logger } from '../lib/logger.js';
import { isValidSlug } from '../lib/slug.js';
import {
  BadRequestError,
  errorResponse,
  ForbiddenError,
  HttpError,
  jsonResponse,
  MethodNotAllowedError,
  NotFoundError,
  UnauthorizedError,
  UnprocessableError,
} from './http.js';

const BASE_PATH = '/-/api/v1';
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 100;
/** Upper bound on how far in the future a link may be set to expire (5 years). */
const MAX_EXPIRY_SECONDS = 5 * 365 * 24 * 60 * 60;
const SCOPE_READ = 'links:read';
const SCOPE_WRITE = 'links:write';

export interface AdminHandlerDeps {
  repo: LinkRepository;
  verifyJwt: JwtVerifier;
  /** Per-environment destination allowlist (from SSM). */
  allowlist: readonly string[];
  /** Short domain for building `short_url` (e.g. `uat.example.link`). */
  shortDomain: string;
  logger?: Logger;
  now?: () => Date;
}

export function createAdminHandler(deps: AdminHandlerDeps) {
  const logger = deps.logger ?? createLogger({ service: 'shortlink' });
  const now = deps.now ?? (() => new Date());

  function shortUrl(slug: string): string {
    return `https://${deps.shortDomain}/${slug}`;
  }

  function detailView(item: LinkItem): Record<string, unknown> {
    return {
      slug: item.slug,
      short_url: shortUrl(item.slug),
      destination_url: item.destination_url,
      org_id: item.org_id,
      status: item.status,
      created_at: item.created_at,
      created_by: item.created_by,
      click_count: item.click_count,
      ...(item.description !== undefined ? { description: item.description } : {}),
      ...(item.expires_at_epoch !== undefined
        ? { expires_at: new Date(item.expires_at_epoch * 1000).toISOString() }
        : {}),
    };
  }

  async function authenticate(event: APIGatewayProxyEventV2): Promise<Principal> {
    const header = event.headers['authorization'] ?? event.headers['Authorization'];
    if (header === undefined || header === '') throw new UnauthorizedError('missing_token');
    const match = /^Bearer\s+(.+)$/i.exec(header.trim());
    if (!match) throw new UnauthorizedError('invalid_authorization');
    try {
      return await deps.verifyJwt(match[1]!.trim());
    } catch (err) {
      // Never log the token; log only a coarse reason.
      logger.warn({
        event: 'auth_failed',
        reason: err instanceof JwtError ? err.reason : 'invalid_token',
      });
      throw new UnauthorizedError('invalid_token');
    }
  }

  function requireScope(principal: Principal, scope: string): void {
    if (!hasScope(principal, scope)) throw new ForbiddenError('insufficient_scope', scope);
  }

  async function handleCreate(
    event: APIGatewayProxyEventV2,
    principal: Principal,
  ): Promise<APIGatewayProxyStructuredResultV2> {
    requireScope(principal, SCOPE_WRITE);
    const body = parseJsonObject(event);
    const parsed = parseCreateBody(body, Math.floor(now().getTime() / 1000));

    const check = validateDestination(parsed.destinationUrl, deps.allowlist);
    if (!check.ok) {
      // 422 + machine-readable reason; the rejected URL is NEVER echoed/logged.
      throw new UnprocessableError('destination_not_allowed', check.code);
    }

    const input: CreateLinkInput = {
      destinationUrl: check.normalizedUrl,
      orgId: parsed.orgId,
      createdBy: principal.clientId,
      ...(parsed.description !== undefined ? { description: parsed.description } : {}),
      ...(parsed.expiresAtEpoch !== undefined ? { expiresAtEpoch: parsed.expiresAtEpoch } : {}),
      ...(parsed.reuseExisting !== undefined ? { reuseExisting: parsed.reuseExisting } : {}),
    };
    const result = await deps.repo.create(input);
    logger.info({
      event: 'link_created',
      slug: result.item.slug,
      org_id: result.item.org_id,
      reused: result.reused,
    });
    return jsonResponse(result.reused ? 200 : 201, {
      slug: result.item.slug,
      short_url: shortUrl(result.item.slug),
      destination_url: result.item.destination_url,
      org_id: result.item.org_id,
      created_at: result.item.created_at,
      ...(result.item.expires_at_epoch !== undefined
        ? { expires_at: new Date(result.item.expires_at_epoch * 1000).toISOString() }
        : {}),
    });
  }

  async function handleGet(
    slug: string,
    principal: Principal,
  ): Promise<APIGatewayProxyStructuredResultV2> {
    requireScope(principal, SCOPE_READ);
    if (!isValidSlug(slug)) throw new NotFoundError('not_found');
    const item = await deps.repo.get(slug);
    if (!item) throw new NotFoundError('not_found');
    return jsonResponse(200, detailView(item));
  }

  async function handleList(
    event: APIGatewayProxyEventV2,
    principal: Principal,
  ): Promise<APIGatewayProxyStructuredResultV2> {
    requireScope(principal, SCOPE_READ);
    const q = event.queryStringParameters ?? {};
    const orgId = q.org_id;
    // org_id is required — there is no unscoped "list everything" (SPEC §4.2/§6.6).
    if (orgId === undefined || orgId === '') throw new BadRequestError('org_id_required');
    const limit = parseLimit(q.limit);

    try {
      const page = await deps.repo.listByOrg(orgId, {
        limit,
        ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
      });
      return jsonResponse(200, {
        items: page.items.map(detailView),
        ...(page.cursor !== undefined ? { next_cursor: page.cursor } : {}),
      });
    } catch (err) {
      if (err instanceof InvalidCursorError) throw new BadRequestError('invalid_cursor');
      throw err;
    }
  }

  async function handleDisable(
    slug: string,
    principal: Principal,
  ): Promise<APIGatewayProxyStructuredResultV2> {
    requireScope(principal, SCOPE_WRITE);
    if (!isValidSlug(slug)) throw new NotFoundError('not_found');
    try {
      const item = await deps.repo.disable(slug);
      logger.info({ event: 'link_disabled', slug: item.slug, org_id: item.org_id });
      return jsonResponse(200, detailView(item));
    } catch (err) {
      if (err instanceof LinkNotFoundError) throw new NotFoundError('not_found');
      throw err;
    }
  }

  async function route(
    event: APIGatewayProxyEventV2,
    principal: Principal,
  ): Promise<APIGatewayProxyStructuredResultV2> {
    const method = event.requestContext.http.method.toUpperCase();
    const path = event.rawPath;
    if (!path.startsWith(BASE_PATH)) throw new NotFoundError('not_found');
    const segments = path
      .slice(BASE_PATH.length)
      .split('/')
      .filter((s) => s.length > 0);

    if (segments[0] !== 'links') throw new NotFoundError('not_found');

    if (segments.length === 1) {
      if (method === 'POST') return handleCreate(event, principal);
      if (method === 'GET') return handleList(event, principal);
      throw new MethodNotAllowedError();
    }
    if (segments.length === 2) {
      if (method === 'GET') return handleGet(segments[1]!, principal);
      throw new MethodNotAllowedError();
    }
    if (segments.length === 3 && segments[2] === 'disable') {
      if (method === 'POST') return handleDisable(segments[1]!, principal);
      throw new MethodNotAllowedError();
    }
    throw new NotFoundError('not_found');
  }

  return async function handler(
    event: APIGatewayProxyEventV2,
    _context?: Context,
  ): Promise<APIGatewayProxyStructuredResultV2> {
    try {
      const principal = await authenticate(event);
      return await route(event, principal);
    } catch (err) {
      if (err instanceof HttpError) return errorResponse(err);
      // Unexpected failure → generic 500, log message only (no token/body/PII).
      logger.error({
        event: 'admin_error',
        message: err instanceof Error ? err.message : 'unknown error',
      });
      return errorResponse(new HttpError(500, 'internal_error'));
    }
  };
}

interface CreateBody {
  destinationUrl: string;
  orgId: string;
  description?: string;
  expiresAtEpoch?: number;
  reuseExisting?: boolean;
}

function parseJsonObject(event: APIGatewayProxyEventV2): Record<string, unknown> {
  if (event.body === undefined || event.body === '') throw new BadRequestError('missing_body');
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('utf8')
    : event.body;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BadRequestError('invalid_json');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BadRequestError('invalid_json');
  }
  return parsed as Record<string, unknown>;
}

function requireNonEmptyString(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new BadRequestError(`invalid_${key}`);
  }
  return value;
}

function parseCreateBody(obj: Record<string, unknown>, nowEpoch: number): CreateBody {
  const destinationUrl = requireNonEmptyString(obj, 'destination_url');
  const orgId = requireNonEmptyString(obj, 'org_id');
  if (orgId.length > 128) throw new BadRequestError('invalid_org_id');

  const out: CreateBody = { destinationUrl, orgId };

  if (obj.description !== undefined) {
    if (typeof obj.description !== 'string' || obj.description.length > 1024) {
      throw new BadRequestError('invalid_description');
    }
    out.description = obj.description;
  }
  if (obj.expires_at !== undefined) {
    if (typeof obj.expires_at !== 'string') throw new BadRequestError('invalid_expires_at');
    const ms = Date.parse(obj.expires_at);
    if (Number.isNaN(ms)) throw new BadRequestError('invalid_expires_at');
    const epoch = Math.floor(ms / 1000);
    if (epoch <= nowEpoch) throw new UnprocessableError('expiry_in_past');
    if (epoch > nowEpoch + MAX_EXPIRY_SECONDS) throw new UnprocessableError('expiry_too_far');
    out.expiresAtEpoch = epoch;
  }
  if (obj.reuse_existing !== undefined) {
    if (typeof obj.reuse_existing !== 'boolean')
      throw new BadRequestError('invalid_reuse_existing');
    out.reuseExisting = obj.reuse_existing;
  }
  return out;
}

function parseLimit(raw: string | undefined): number {
  if (raw === undefined) return DEFAULT_LIST_LIMIT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new BadRequestError('invalid_limit');
  return Math.min(n, MAX_LIST_LIMIT);
}
