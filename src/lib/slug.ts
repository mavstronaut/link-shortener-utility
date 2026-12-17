/**
 * Slug generation and validation (SPEC.md §5.2, D-3).
 *
 * 8-character base62 slugs from a CSPRNG, with no semantic content: a slug
 * reveals nothing about org, timestamp, or destination (tenant-isolation
 * requirement). Rejection sampling removes modulo bias so the distribution
 * over the 62-char alphabet is uniform.
 *
 * Keyspace ~62^8 ≈ 2.1×10^14 — non-enumerable at our volumes; the residual
 * collision risk is handled by the conditional-put + retry in the data layer.
 */

import { randomBytes } from 'node:crypto';

export const SLUG_LENGTH = 8;
export const SLUG_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
export const SLUG_REGEX = /^[A-Za-z0-9]{8}$/;

// 62 symbols. The largest multiple of 62 that fits in a byte is 248 (= 4×62);
// bytes >= 248 would bias the low residues, so we reject and redraw them.
const ALPHABET_SIZE = SLUG_ALPHABET.length; // 62
const REJECTION_THRESHOLD = 256 - (256 % ALPHABET_SIZE); // 248

/**
 * Reserved slugs that must never be minted. The `/-/` admin prefix and the
 * `^[A-Za-z0-9]{8}$` regex already make real reserved paths unreachable, but we
 * keep an explicit denylist as belt-and-braces (SPEC.md §5.2). Entries are
 * compared case-insensitively.
 */
const RESERVED_SLUGS: ReadonlySet<string> = new Set(['health'].map((s) => s.toLowerCase()));

export function isReservedSlug(slug: string): boolean {
  return RESERVED_SLUGS.has(slug.toLowerCase());
}

/** True iff `slug` is a syntactically valid slug (charset + length). */
export function isValidSlug(slug: string): boolean {
  return SLUG_REGEX.test(slug);
}

/**
 * Generate one unbiased base62 slug. Draws random bytes in batches and applies
 * rejection sampling; loops until `SLUG_LENGTH` accepted symbols are collected.
 */
function generateOnce(): string {
  const out: string[] = [];
  while (out.length < SLUG_LENGTH) {
    // Over-provision to reduce the number of syscalls; ~3% of bytes are rejected.
    const bytes = randomBytes(SLUG_LENGTH * 2);
    for (let i = 0; i < bytes.length && out.length < SLUG_LENGTH; i++) {
      const b = bytes[i]!;
      if (b < REJECTION_THRESHOLD) {
        out.push(SLUG_ALPHABET[b % ALPHABET_SIZE]!);
      }
    }
  }
  return out.join('');
}

/**
 * Generate a slug that is valid and not reserved. Reserved collisions are
 * astronomically unlikely, but we regenerate rather than emit one.
 */
export function generateSlug(): string {
  for (let attempt = 0; attempt < 5; attempt++) {
    const slug = generateOnce();
    if (!isReservedSlug(slug)) return slug;
  }
  // Practically unreachable; surfaces a broken CSPRNG rather than looping forever.
  throw new Error('slug generation failed to produce a non-reserved slug');
}
