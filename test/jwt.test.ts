import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  SignJWT,
  type JSONWebKeySet,
  type JWTVerifyGetKey,
  type KeyLike,
} from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { createJwtVerifier, hasScope, JwtError, type JwtVerifier } from '../src/auth/jwt.js';

const ISSUER = 'https://uat-tenant.example.auth0.com/';
const AUDIENCE = 'https://uat.example.link/-/api';
const KID = 'test-key-1';

let signingKey: KeyLike; // matches the JWKS
let foreignKey: KeyLike; // NOT in the JWKS (for bad-signature tests)
let jwks: JWTVerifyGetKey;
let verify: JwtVerifier;

interface TokenOpts {
  scope?: string;
  permissions?: string[];
  issuer?: string;
  audience?: string;
  expEpoch?: number;
  key?: KeyLike;
  alg?: string;
  azp?: string;
}

function nowEpoch(): number {
  return Math.floor(Date.now() / 1000);
}

async function mintToken(opts: TokenOpts = {}): Promise<string> {
  const claims: Record<string, unknown> = { azp: opts.azp ?? 'client_abc' };
  if (opts.scope !== undefined) claims.scope = opts.scope;
  if (opts.permissions !== undefined) claims.permissions = opts.permissions;
  return new SignJWT(claims)
    .setProtectedHeader({ alg: opts.alg ?? 'RS256', kid: KID })
    .setIssuedAt()
    .setIssuer(opts.issuer ?? ISSUER)
    .setAudience(opts.audience ?? AUDIENCE)
    .setExpirationTime(opts.expEpoch ?? nowEpoch() + 3600)
    .sign(opts.key ?? signingKey);
}

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  signingKey = pair.privateKey;
  const jwk = await exportJWK(pair.publicKey);
  const set: JSONWebKeySet = { keys: [{ ...jwk, kid: KID, alg: 'RS256', use: 'sig' }] };
  jwks = createLocalJWKSet(set);

  const foreign = await generateKeyPair('RS256');
  foreignKey = foreign.privateKey;

  verify = createJwtVerifier({ issuer: ISSUER, audience: AUDIENCE, jwks });
});

describe('createJwtVerifier — valid tokens', () => {
  it('accepts a well-formed token and extracts client id + scopes', async () => {
    const token = await mintToken({ scope: 'links:read links:write' });
    const principal = await verify(token);
    expect(principal.clientId).toBe('client_abc');
    expect(principal.scopes).toContain('links:read');
    expect(principal.scopes).toContain('links:write');
    expect(hasScope(principal, 'links:write')).toBe(true);
  });

  it('reads scopes from the permissions array too', async () => {
    const token = await mintToken({ permissions: ['links:read'] });
    const principal = await verify(token);
    expect(principal.scopes).toEqual(['links:read']);
  });
});

describe('createJwtVerifier — rejections', () => {
  it('rejects an expired token', async () => {
    const token = await mintToken({ expEpoch: nowEpoch() - 3600 });
    await expect(verify(token)).rejects.toBeInstanceOf(JwtError);
  });

  it('rejects a wrong audience (cross-environment token)', async () => {
    const token = await mintToken({ audience: 'https://prod.example.link/-/api' });
    await expect(verify(token)).rejects.toBeInstanceOf(JwtError);
  });

  it('rejects a wrong issuer (cross-tenant token)', async () => {
    const token = await mintToken({ issuer: 'https://prod-tenant.example.auth0.com/' });
    await expect(verify(token)).rejects.toBeInstanceOf(JwtError);
  });

  it('rejects a token signed by a key not in the JWKS (bad signature)', async () => {
    const token = await mintToken({ key: foreignKey });
    await expect(verify(token)).rejects.toBeInstanceOf(JwtError);
  });

  it('rejects a token whose algorithm is not the pinned RS256', async () => {
    const es = await generateKeyPair('ES256');
    const esJwk = await exportJWK(es.publicKey);
    const esVerify = createJwtVerifier({
      issuer: ISSUER,
      audience: AUDIENCE,
      jwks: createLocalJWKSet({ keys: [{ ...esJwk, kid: KID, alg: 'ES256', use: 'sig' }] }),
      // verifier still only allows RS256
    });
    const token = await new SignJWT({ azp: 'client_abc', scope: 'links:read' })
      .setProtectedHeader({ alg: 'ES256', kid: KID })
      .setIssuedAt()
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setExpirationTime(nowEpoch() + 3600)
      .sign(es.privateKey);
    await expect(esVerify(token)).rejects.toBeInstanceOf(JwtError);
  });

  it('rejects a garbage token string', async () => {
    await expect(verify('not.a.jwt')).rejects.toBeInstanceOf(JwtError);
  });

  it('rejects a token that carries no exp claim (would never expire)', async () => {
    const token = await new SignJWT({ azp: 'client_abc', scope: 'links:read' })
      .setProtectedHeader({ alg: 'RS256', kid: KID })
      .setIssuedAt()
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .sign(signingKey); // deliberately no setExpirationTime()
    await expect(verify(token)).rejects.toBeInstanceOf(JwtError);
  });

  it('rejects a validly-signed token with neither azp nor sub', async () => {
    const token = await new SignJWT({ scope: 'links:read' })
      .setProtectedHeader({ alg: 'RS256', kid: KID })
      .setIssuedAt()
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setExpirationTime(nowEpoch() + 3600)
      .sign(signingKey);
    await expect(verify(token)).rejects.toBeInstanceOf(JwtError);
  });
});
