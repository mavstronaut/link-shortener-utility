import { describe, expect, it } from 'vitest';
import { classifyUserAgent, truncateIp } from '../src/lib/privacy.js';

describe('truncateIp — IPv4', () => {
  it('truncates to a /24', () => {
    expect(truncateIp('203.0.113.42')).toBe('203.0.113.0/24');
    expect(truncateIp('10.1.2.3')).toBe('10.1.2.0/24');
  });

  it('never returns the full final octet', () => {
    expect(truncateIp('192.168.1.255')).toBe('192.168.1.0/24');
  });

  it('rejects out-of-range or malformed dotted quads', () => {
    expect(truncateIp('256.1.1.1')).toBeUndefined();
    expect(truncateIp('1.2.3')).toBeUndefined();
    expect(truncateIp('1.2.3.4.5')).toBeUndefined();
    expect(truncateIp('a.b.c.d')).toBeUndefined();
  });
});

describe('truncateIp — IPv6', () => {
  it('truncates to a /48 (first three hextets)', () => {
    expect(truncateIp('2001:db8:85a3:1:2:3:4:5')).toBe('2001:db8:85a3::/48');
  });

  it('handles :: compression', () => {
    expect(truncateIp('2001:db8::1')).toBe('2001:db8:0::/48');
    expect(truncateIp('::1')).toBe('0:0:0::/48');
  });

  it('rejects malformed IPv6 and IPv4-mapped forms', () => {
    expect(truncateIp('2001::db8::1')).toBeUndefined(); // two '::'
    expect(truncateIp('::ffff:1.2.3.4')).toBeUndefined(); // embedded IPv4
    expect(truncateIp('gggg::1')).toBeUndefined();
  });
});

describe('truncateIp — empty/absent', () => {
  it('returns undefined so the field is omitted', () => {
    expect(truncateIp(undefined)).toBeUndefined();
    expect(truncateIp(null)).toBeUndefined();
    expect(truncateIp('')).toBeUndefined();
    expect(truncateIp('   ')).toBeUndefined();
  });
});

describe('classifyUserAgent', () => {
  it('returns unknown for missing UA', () => {
    expect(classifyUserAgent(undefined)).toBe('unknown');
    expect(classifyUserAgent('')).toBe('unknown');
  });

  it('classifies bots/scanners/CLI tools first', () => {
    expect(classifyUserAgent('Googlebot/2.1')).toBe('bot');
    expect(classifyUserAgent('curl/8.4.0')).toBe('bot');
    expect(classifyUserAgent('Mozilla/5.0 (X11) HeadlessChrome/120')).toBe('bot');
  });

  it('distinguishes Edge/Opera/Samsung before Chrome/Safari', () => {
    expect(classifyUserAgent('Mozilla/5.0 (Windows) Chrome/120 Safari/537.36 Edg/120')).toBe(
      'edge',
    );
    expect(classifyUserAgent('Mozilla/5.0 Chrome/120 Safari/537.36 OPR/106')).toBe('opera');
    expect(classifyUserAgent('Mozilla/5.0 SamsungBrowser/23 Chrome/115 Safari/537.36')).toBe(
      'samsung',
    );
  });

  it('classifies mainstream browsers', () => {
    expect(classifyUserAgent('Mozilla/5.0 Firefox/121')).toBe('firefox');
    expect(classifyUserAgent('Mozilla/5.0 (iPhone) CriOS/120 Safari/604')).toBe('chrome');
    expect(classifyUserAgent('Mozilla/5.0 Chrome/120 Safari/537.36')).toBe('chrome');
    expect(classifyUserAgent('Mozilla/5.0 (iPhone) Version/17 Safari/604.1')).toBe('safari');
  });

  it('never leaks the raw UA/version in the family label', () => {
    const family = classifyUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_1) Safari/604.1');
    expect(family).toBe('safari');
    expect(family).not.toContain('17');
    expect(family).not.toContain('iPhone');
  });
});
