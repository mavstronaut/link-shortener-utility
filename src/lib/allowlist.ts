/**
 * Destination allowlist validator (SPEC.md §6.1).
 *
 * This is the single most important control in the service: it is what stops
 * the redirect endpoint from being turned into an open redirect / phishing
 * amplifier on a trusted branded domain. It is a pure function with no I/O so
 * it can be exhaustively unit-tested; the per-environment allowlist is passed
 * in by the caller (sourced from SSM at runtime, never hardcoded here).
 *
 * Design choices (deliberately strict — "more restrictive interpretation"):
 *  - Only `https:` is ever accepted.
 *  - Any userinfo (`user:pass@host`) is rejected outright.
 *  - Any non-default port is rejected. An explicit `:443` is indistinguishable
 *    from no port after WHATWG normalization, so it is treated as standard
 *    HTTPS to the same allowlisted host (semantically identical, not a bypass).
 *  - Host matching is on the WHATWG-parsed hostname, never a substring of the
 *    raw URL string, so `evil.com/app.example.com` and
 *    `app.example.com.evil.com` both fail.
 *  - Hostnames are compared as lowercase ASCII. The URL parser punycodes
 *    non-ASCII hosts, so a unicode/punycode homograph of an allowlisted host
 *    resolves to a different `xn--` label and fails to match.
 *  - Allowlist entries are exact hosts (`app.example.com`) or single-label
 *    wildcards (`*.alerts.example.com`, matching exactly one leading label).
 *
 * On success the validator returns the WHATWG-normalized serialization
 * (`normalizedUrl`) — the exact string the security decision was made on.
 * Callers should persist and redirect to THAT, never the raw input, so the
 * stored destination can never diverge from what was validated.
 *
 * Reason codes are machine-readable and safe to log. The rejected URL itself
 * is NEVER returned or logged (SPEC.md §6.4).
 */

export type AllowlistRejectionCode =
  | 'empty_allowlist'
  | 'unparseable'
  | 'scheme_not_https'
  | 'userinfo_present'
  | 'port_present'
  | 'empty_host'
  | 'invalid_host_chars'
  | 'host_not_allowed';

export type AllowlistResult =
  | { ok: true; hostname: string; normalizedUrl: string }
  | { ok: false; code: AllowlistRejectionCode };

/** Hostnames are ASCII after WHATWG parsing (punycode for IDNs). */
const HOSTNAME_CHARS = /^[a-z0-9.-]+$/;

/**
 * Normalize an allowlist entry: lowercase, and classify as exact host or a
 * single-label wildcard. Invalid/empty entries are dropped by the caller-facing
 * matcher (they simply never match).
 */
interface AllowlistPattern {
  /** For exact: the host. For wildcard: the suffix after `*.` */
  value: string;
  wildcard: boolean;
}

function parsePattern(entry: string): AllowlistPattern | null {
  const e = entry.trim().toLowerCase();
  if (e.length === 0) return null;
  if (e.startsWith('*.')) {
    const suffix = e.slice(2);
    // Suffix must be a plausible host, carry no further wildcard, and contain at
    // least one dot (>= two labels). This refuses dangerously broad patterns
    // like `*.com` / `*.tech` that a fat-fingered config could use to open the
    // redirector to an entire TLD. (Full public-suffix defense is out of scope;
    // the allowlist is operator-controlled config — this is a guardrail, not a
    // trust boundary.)
    if (
      suffix.length === 0 ||
      suffix.includes('*') ||
      !suffix.includes('.') ||
      !HOSTNAME_CHARS.test(suffix)
    ) {
      return null;
    }
    return { value: suffix, wildcard: true };
  }
  if (e.includes('*') || !HOSTNAME_CHARS.test(e)) return null;
  return { value: e, wildcard: false };
}

function hostMatches(hostname: string, pattern: AllowlistPattern): boolean {
  if (!pattern.wildcard) {
    return hostname === pattern.value;
  }
  // `*.suffix` matches exactly one leading label: `<label>.suffix`, label != ''
  // and containing no dot. This rejects both the bare suffix and deeper nests.
  const dotSuffix = `.${pattern.value}`;
  if (!hostname.endsWith(dotSuffix)) return false;
  const label = hostname.slice(0, hostname.length - dotSuffix.length);
  return label.length > 0 && !label.includes('.');
}

/**
 * Validate a destination URL against the allowlist.
 *
 * @param rawUrl   The full destination URL (query/fragment allowed and, on the
 *                 caller side, preserved verbatim — see SPEC.md §6.1/D-13).
 * @param allowlist Configured allowed hosts for the current environment.
 */
export function validateDestination(rawUrl: string, allowlist: readonly string[]): AllowlistResult {
  const patterns = allowlist.map(parsePattern).filter((p): p is AllowlistPattern => p !== null);
  if (patterns.length === 0) {
    // Fail closed: an empty/misconfigured allowlist must never allow anything.
    return { ok: false, code: 'empty_allowlist' };
  }

  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, code: 'unparseable' };
  }

  if (url.protocol !== 'https:') return { ok: false, code: 'scheme_not_https' };
  if (url.username !== '' || url.password !== '') return { ok: false, code: 'userinfo_present' };
  if (url.port !== '') return { ok: false, code: 'port_present' };

  const hostname = url.hostname.toLowerCase();
  if (hostname === '') return { ok: false, code: 'empty_host' };
  // Reject leading/trailing dots, empty labels, and any non-ASCII leftovers.
  if (
    !HOSTNAME_CHARS.test(hostname) ||
    hostname.startsWith('.') ||
    hostname.endsWith('.') ||
    hostname.includes('..')
  ) {
    return { ok: false, code: 'invalid_host_chars' };
  }

  for (const pattern of patterns) {
    if (hostMatches(hostname, pattern)) return { ok: true, hostname, normalizedUrl: url.href };
  }
  return { ok: false, code: 'host_not_allowed' };
}
