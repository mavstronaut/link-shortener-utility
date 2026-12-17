/**
 * DynamoDB item model for the `short_links` table (SPEC.md §5.1).
 *
 * The data layer stores exactly what it is given: `destination_url` is expected
 * to already be validated + normalized by the caller (admin handler) via the
 * allowlist validator (`src/lib/allowlist.ts`). The repository performs no
 * allowlist checks itself — separation of concerns keeps this layer pure
 * storage and keeps the one open-redirect control in a single audited module.
 */

export type LinkStatus = 'active' | 'disabled';

export interface LinkItem {
  /** 8-char base62 slug (partition key). */
  slug: string;
  /** Validated + normalized destination (see module note). */
  destination_url: string;
  /** Opaque tenant identifier; never derived from or exposed in the slug. */
  org_id: string;
  status: LinkStatus;
  /** ISO8601 creation timestamp. */
  created_at: string;
  /** Auth0 client ID of the creating service. */
  created_by: string;
  /** Optional operator note. Must not contain customer PII (documented in API). */
  description?: string;
  /** Optional TTL attribute, epoch SECONDS. Expiry is also enforced at read time. */
  expires_at_epoch?: number;
  /** Best-effort click counter (SPEC.md §7). */
  click_count: number;
  /**
   * Internal index attribute: `org_id` + destination, present ONLY while the
   * link is active. Backs a sparse GSI used for exact-match reuse lookup
   * (see repository.ts). Removed on disable so disabled links drop out of the
   * index and are never reused. Not part of the public API shape.
   */
  active_reuse_key?: string;
}

export interface CreateLinkInput {
  /** Pre-validated, normalized (`URL.href`) destination. */
  destinationUrl: string;
  orgId: string;
  /** Auth0 client ID of the caller. */
  createdBy: string;
  description?: string;
  /** Optional expiry, epoch SECONDS. */
  expiresAtEpoch?: number;
  /**
   * When true (default), an existing *active* link for the same
   * (orgId, destinationUrl) pair is returned instead of minting a new slug.
   * Makes the "one link per org per notification" pattern automatic (SPEC.md §4.2).
   */
  reuseExisting?: boolean;
}

export interface CreateLinkResult {
  item: LinkItem;
  /** True if an existing active link was returned instead of a new one. */
  reused: boolean;
}

export interface ListPage {
  items: LinkItem[];
  /** Opaque pagination cursor; present only if more pages exist. */
  cursor?: string;
}
