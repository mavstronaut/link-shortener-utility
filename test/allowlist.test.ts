import { describe, expect, it } from 'vitest';
import { validateDestination, type AllowlistRejectionCode } from '../src/lib/allowlist.js';

// Synthetic test allowlist only (SPEC.md §9) — example.com family, never real hosts.
const ALLOWLIST = ['app.example.com', '*.alerts.example.com'];

function expectRejected(rawUrl: string, code: AllowlistRejectionCode): void {
  const result = validateDestination(rawUrl, ALLOWLIST);
  expect(result.ok, `expected ${rawUrl} to be rejected`).toBe(false);
  if (!result.ok) expect(result.code).toBe(code);
}

function expectAllowed(rawUrl: string): void {
  const result = validateDestination(rawUrl, ALLOWLIST);
  expect(result.ok, `expected ${rawUrl} to be allowed`).toBe(true);
}

describe('validateDestination — positive cases', () => {
  it('allows an exact allowlisted host', () => {
    expectAllowed('https://app.example.com/');
  });

  it('allows an exact host with a path', () => {
    expectAllowed('https://app.example.com/alerts/view');
  });

  it('preserves-and-allows a URL carrying creation-time query params (D-13)', () => {
    expectAllowed('https://app.example.com/a?source=sms&zone=42');
  });

  it('allows a URL with a fragment', () => {
    expectAllowed('https://app.example.com/a#section');
  });

  it('allows a single-label subdomain of a wildcard entry', () => {
    expectAllowed('https://x.alerts.example.com/');
  });

  it('is case-insensitive on scheme and host', () => {
    expectAllowed('HTTPS://APP.EXAMPLE.COM/');
  });

  it('accepts an explicit default port (:443 is normalized to no port)', () => {
    // Semantically identical to no port; effective host is still allowlisted.
    expectAllowed('https://app.example.com:443/');
  });

  it('returns the WHATWG-normalized URL for the caller to persist', () => {
    const result = validateDestination('https://app.example.com/a?source=sms&zone=42', ALLOWLIST);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.hostname).toBe('app.example.com');
      expect(result.normalizedUrl).toBe('https://app.example.com/a?source=sms&zone=42');
    }
  });

  it('treats backslashes as slashes without changing the effective host', () => {
    // WHATWG converts `\` to `/` for special schemes, so the host is genuinely
    // the allowlisted host and the rest is path — not a userinfo/host bypass.
    expectAllowed('https://app.example.com\\@evil.com');
  });
});

describe('validateDestination — SPEC.md §9 negative table', () => {
  it('rejects http:// downgrade', () => {
    expectRejected('http://app.example.com/', 'scheme_not_https');
  });

  it('rejects javascript: URI', () => {
    expectRejected('javascript:alert(1)', 'scheme_not_https');
  });

  it('rejects data: URI', () => {
    expectRejected('data:text/html,<script>alert(1)</script>', 'scheme_not_https');
  });

  it('rejects userinfo trick (host in username, real host is evil.com)', () => {
    expectRejected('https://app.example.com@evil.com/', 'userinfo_present');
  });

  it('rejects password userinfo form', () => {
    expectRejected('https://user:pass@app.example.com/', 'userinfo_present');
  });

  it('rejects suffix trick (app.example.com.evil.com)', () => {
    expectRejected('https://app.example.com.evil.com/', 'host_not_allowed');
  });

  it('rejects substring trick (evil.com/app.example.com)', () => {
    expectRejected('https://evil.com/app.example.com', 'host_not_allowed');
  });

  it('rejects a unicode/punycode homograph of an allowlisted host', () => {
    // "аpp.example.com" with a Cyrillic 'а' (U+0430) punycodes to xn--...
    expectRejected('https://аpp.example.com/', 'host_not_allowed');
  });

  it('rejects protocol-relative //evil.com (unparseable without base)', () => {
    expectRejected('//evil.com', 'unparseable');
  });

  it('rejects a malformed URL', () => {
    expectRejected('https://', 'unparseable');
  });
});

describe('validateDestination — additional hardening', () => {
  it('rejects an explicit non-default port', () => {
    expectRejected('https://app.example.com:8443/', 'port_present');
  });

  it('rejects an IPv4-literal host', () => {
    expectRejected('https://192.168.0.1/', 'host_not_allowed');
  });

  it('rejects decimal/hex IPv4 forms (parser normalizes them to a dotted IP)', () => {
    expectRejected('https://2130706433/', 'host_not_allowed'); // 127.0.0.1
    expectRejected('https://0x7f000001/', 'host_not_allowed'); // 127.0.0.1
  });

  it('rejects an IPv6-literal host (brackets are non-host chars)', () => {
    expectRejected('https://[::1]/', 'invalid_host_chars');
  });

  it('rejects an empty-label host (double dot)', () => {
    expectRejected('https://app..example.com/', 'invalid_host_chars');
  });

  it('rejects a backslash-suffix trick pointing at evil.com', () => {
    expectRejected('https://evil.com\\.app.example.com/', 'host_not_allowed');
  });

  it('rejects the bare wildcard suffix (no leading label)', () => {
    expectRejected('https://alerts.example.com/', 'host_not_allowed');
  });

  it('rejects a multi-label host under a single-label wildcard', () => {
    expectRejected('https://a.b.alerts.example.com/', 'host_not_allowed');
  });

  it('fails closed on a dangerously broad wildcard config (*.com / *.tech)', () => {
    // Such a pattern is dropped as invalid, leaving no valid patterns → closed.
    for (const bad of ['*.com', '*.tech']) {
      const result = validateDestination('https://evil.com/', [bad]);
      expect(result.ok, `pattern ${bad} must not open the redirector`).toBe(false);
      if (!result.ok) expect(result.code).toBe('empty_allowlist');
    }
  });

  it('rejects a trailing-dot FQDN form of an allowlisted host', () => {
    expectRejected('https://app.example.com./', 'invalid_host_chars');
  });

  it('fails closed on an empty allowlist', () => {
    const result = validateDestination('https://app.example.com/', []);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('empty_allowlist');
  });

  it('fails closed on an allowlist of only invalid entries', () => {
    const result = validateDestination('https://app.example.com/', ['', '*', '**.x']);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('empty_allowlist');
  });

  it('never returns the rejected URL in the result', () => {
    const result = validateDestination('https://evil.com/secret-token', ALLOWLIST);
    expect(JSON.stringify(result)).not.toContain('evil.com');
    expect(JSON.stringify(result)).not.toContain('secret-token');
  });
});
