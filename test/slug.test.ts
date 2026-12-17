import { describe, expect, it } from 'vitest';
import {
  SLUG_ALPHABET,
  SLUG_LENGTH,
  SLUG_REGEX,
  generateSlug,
  isReservedSlug,
  isValidSlug,
} from '../src/lib/slug.js';

const ALPHABET_SET = new Set(SLUG_ALPHABET.split(''));

describe('slug charset and shape', () => {
  it('has a 62-character base62 alphabet with no duplicates', () => {
    expect(SLUG_ALPHABET).toHaveLength(62);
    expect(ALPHABET_SET.size).toBe(62);
  });

  it('generates slugs of the configured length using only alphabet chars', () => {
    for (let i = 0; i < 1000; i++) {
      const slug = generateSlug();
      expect(slug).toHaveLength(SLUG_LENGTH);
      expect(SLUG_REGEX.test(slug)).toBe(true);
      for (const ch of slug) expect(ALPHABET_SET.has(ch)).toBe(true);
    }
  });

  it('never emits a reserved slug', () => {
    expect(isReservedSlug('health')).toBe(true);
    expect(isReservedSlug('HEALTH')).toBe(true);
    expect(isReservedSlug('abcdefgh')).toBe(false);
  });
});

describe('isValidSlug', () => {
  it('accepts exactly-8 base62 strings', () => {
    expect(isValidSlug('aB3dEf9Z')).toBe(true);
  });

  it('rejects wrong length', () => {
    expect(isValidSlug('aB3dEf9')).toBe(false); // 7
    expect(isValidSlug('aB3dEf9Z0')).toBe(false); // 9
  });

  it('rejects non-base62 characters', () => {
    expect(isValidSlug('aB3dEf-9')).toBe(false);
    expect(isValidSlug('aB3dEf 9')).toBe(false);
    expect(isValidSlug('aB3dEf.9')).toBe(false);
    expect(isValidSlug('-health-')).toBe(false);
  });
});

describe('slug uniqueness and distribution sanity (no modulo bias)', () => {
  it('produces effectively unique slugs across a large sample', () => {
    const N = 20_000;
    const seen = new Set<string>();
    for (let i = 0; i < N; i++) seen.add(generateSlug());
    // Collisions in 20k draws from a 2.1e14 keyspace should be zero.
    expect(seen.size).toBe(N);
  });

  it('has a roughly uniform per-position character distribution', () => {
    const N = 60_000;
    // Count how often each alphabet symbol appears in the first position.
    const counts = new Map<string, number>();
    for (const ch of SLUG_ALPHABET) counts.set(ch, 0);
    for (let i = 0; i < N; i++) {
      const first = generateSlug()[0]!;
      counts.set(first, (counts.get(first) ?? 0) + 1);
    }
    const expected = N / SLUG_ALPHABET.length; // ~967 per symbol
    // With no modulo bias, every symbol should land within a generous band of
    // the expected count. A biased mod would push some symbols well outside it.
    for (const [ch, count] of counts) {
      expect(count, `symbol ${ch} count ${count} vs expected ~${expected}`).toBeGreaterThan(
        expected * 0.6,
      );
      expect(count, `symbol ${ch} count ${count} vs expected ~${expected}`).toBeLessThan(
        expected * 1.4,
      );
    }
  });
});
