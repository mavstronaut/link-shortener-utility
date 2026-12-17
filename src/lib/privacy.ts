/**
 * Privacy-safe telemetry helpers (SPEC.md §6.4).
 *
 * Pure functions, no I/O. Two jobs:
 *  - `truncateIp`: reduce a client IP to a coarse network prefix (IPv4 /24,
 *    IPv6 /48) so click telemetry can never carry a full, individual-linkable
 *    address. Anything unparseable returns `undefined` (the field is omitted —
 *    fail safe, never log a raw/garbage value).
 *  - `classifyUserAgent`: collapse a User-Agent header to a coarse family with
 *    NO version string and NO device/PII detail.
 */

/** IPv4 → `a.b.c.0/24`, or undefined if not a valid dotted quad. */
function truncateIpv4(ip: string): string | undefined {
  const parts = ip.split('.');
  if (parts.length !== 4) return undefined;
  const octets: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return undefined;
    const n = Number(p);
    if (n > 255) return undefined;
    octets.push(n);
  }
  return `${octets[0]!}.${octets[1]!}.${octets[2]!}.0/24`;
}

/** IPv6 → first three hextets + `::/48`, or undefined if not parseable. */
function truncateIpv6(ip: string): string | undefined {
  // IPv4-mapped / embedded-IPv4 forms are uncommon here and fiddly — omit them
  // rather than risk a wrong truncation.
  if (ip.includes('.')) return undefined;

  const halves = ip.split('::');
  if (halves.length > 2) return undefined;

  const toGroups = (s: string): string[] => (s.length > 0 ? s.split(':') : []);
  let groups: string[];
  if (halves.length === 2) {
    const head = toGroups(halves[0]!);
    const tail = toGroups(halves[1]!);
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return undefined; // '::' must compress at least one group
    groups = [...head, ...Array<string>(missing).fill('0'), ...tail];
  } else {
    groups = toGroups(ip);
  }
  if (groups.length !== 8) return undefined;

  const norm: string[] = [];
  for (const g of groups) {
    if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return undefined;
    norm.push(parseInt(g, 16).toString(16));
  }
  return `${norm[0]!}:${norm[1]!}:${norm[2]!}::/48`;
}

/**
 * Truncate a client IP to a coarse prefix. Returns undefined for missing or
 * unparseable input so callers omit the field entirely.
 */
export function truncateIp(ip: string | undefined | null): string | undefined {
  if (!ip) return undefined;
  const trimmed = ip.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.includes(':')) return truncateIpv6(trimmed);
  return truncateIpv4(trimmed);
}

export type UserAgentFamily =
  'bot' | 'edge' | 'opera' | 'samsung' | 'firefox' | 'chrome' | 'safari' | 'other' | 'unknown';

/**
 * Collapse a User-Agent to a coarse family. No versions, no OS/device detail —
 * just enough to distinguish broad client classes for analytics. Order matters
 * (e.g. Edge/Opera/Samsung UAs also contain "Chrome"/"Safari").
 */
export function classifyUserAgent(ua: string | undefined | null): UserAgentFamily {
  if (!ua) return 'unknown';
  const s = ua.toLowerCase();
  if (/bot|crawl|spider|slurp|curl|wget|python-requests|headless|scanner|monitor/.test(s)) {
    return 'bot';
  }
  if (s.includes('edg')) return 'edge';
  if (s.includes('opr') || s.includes('opera')) return 'opera';
  if (s.includes('samsungbrowser')) return 'samsung';
  if (s.includes('firefox') || s.includes('fxios')) return 'firefox';
  if (s.includes('chrome') || s.includes('crios') || s.includes('chromium')) return 'chrome';
  if (s.includes('safari')) return 'safari';
  return 'other';
}
