/**
 * Auth0 M2M JWT validation (SPEC.md §4.2, §6.2, D-8).
 *
 * Validates issuer, audience, expiry, and signature (via JWKS) for a
 * client-credentials access token, and extracts the client ID + scopes.
 *
 * Per-environment: issuer, audience, and the JWKS source are all injected — no
 * hardcoded or default tenant. Distinct audiences per environment mean a token
 * minted by one environment's Auth0 tenant fails validation in every other
 * environment. Signature validation is never disabled: tests supply a locally
 * generated key pair via a local JWKS, not a bypass.
 *
 * Algorithms are pinned (RS256 by default); `alg: none` and any unpinned
 * algorithm are rejected by `jose`.
 */

import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from 'jose';

export interface Principal {
  /** Auth0 client ID of the calling service (from `azp`, falling back to `sub`). */
  clientId: string;
  scopes: readonly string[];
}

/** Non-sensitive verification failure; the `reason` is a coarse code for logs only. */
export class JwtError extends Error {
  constructor(readonly reason: string) {
    super(`jwt verification failed: ${reason}`);
    this.name = 'JwtError';
  }
}

export interface JwtVerifierConfig {
  issuer: string;
  audience: string;
  jwks: JWTVerifyGetKey;
  /** Allowed signing algorithms. Defaults to RS256 (Auth0 M2M default). */
  algorithms?: readonly string[];
}

export type JwtVerifier = (token: string) => Promise<Principal>;

/** Build the production JWKS resolver (cached + rate-limited by jose). */
export function createRemoteJwks(jwksUri: string): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(jwksUri));
}

/** Extract scopes from the `scope` string and/or `permissions` array claims. */
export function extractScopes(payload: JWTPayload): string[] {
  const scopes = new Set<string>();
  const scope = payload['scope'];
  if (typeof scope === 'string') {
    for (const s of scope.split(' ')) if (s.length > 0) scopes.add(s);
  }
  const permissions = payload['permissions'];
  if (Array.isArray(permissions)) {
    for (const p of permissions) if (typeof p === 'string') scopes.add(p);
  }
  return [...scopes];
}

export function hasScope(principal: Principal, scope: string): boolean {
  return principal.scopes.includes(scope);
}

interface JoseErrorLike {
  code?: unknown;
}

function reasonFromError(err: unknown): string {
  const code = (err as JoseErrorLike).code;
  return typeof code === 'string' ? code : 'invalid_token';
}

export function createJwtVerifier(config: JwtVerifierConfig): JwtVerifier {
  const algorithms = [...(config.algorithms ?? ['RS256'])];
  return async function verify(token: string): Promise<Principal> {
    let payload: JWTPayload;
    try {
      const result = await jwtVerify(token, config.jwks, {
        issuer: config.issuer,
        audience: config.audience,
        algorithms,
        // Require an expiry claim: jose does not mandate `exp`, so without this
        // a token minted with no expiry would be accepted indefinitely.
        requiredClaims: ['exp'],
      });
      payload = result.payload;
    } catch (err) {
      // Coarse reason for server-side logs only; callers surface a generic 401.
      throw new JwtError(reasonFromError(err));
    }
    const azp = payload.azp;
    const sub = payload.sub;
    const clientId =
      typeof azp === 'string' && azp.length > 0
        ? azp
        : typeof sub === 'string' && sub.length > 0
          ? sub
          : undefined;
    // Reject rather than degrade the audit trail to a placeholder client id.
    if (clientId === undefined) throw new JwtError('missing_client_id');
    return { clientId, scopes: extractScopes(payload) };
  };
}
