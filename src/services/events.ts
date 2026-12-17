/**
 * EventBridge click-event publisher (SPEC.md §7, D-12).
 *
 * Emits `link.clicked` events so downstream analytics consume events rather
 * than parsing logs. The event detail follows the same privacy rules as logs:
 * no full IP, no PII — org-level attribution only (a shared per-org link tells
 * you *that* an org's recipient clicked, not *which* one).
 */

import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import type { UserAgentFamily } from '../lib/privacy.js';

export type ClickOutcome = 'redirected' | 'not_found' | 'disabled' | 'expired';

export interface ClickEventDetail {
  slug: string;
  org_id: string;
  outcome: ClickOutcome;
  /** ISO8601 */
  timestamp: string;
  ua_family: UserAgentFamily;
}

export interface ClickEventPublisher {
  publish(detail: ClickEventDetail): Promise<void>;
}

export interface EventBridgePublisherConfig {
  client: EventBridgeClient;
  eventBusName: string;
  source?: string;
}

const DETAIL_TYPE = 'link.clicked';

export function createEventBridgePublisher(
  config: EventBridgePublisherConfig,
): ClickEventPublisher {
  const source = config.source ?? 'shortlink';
  return {
    async publish(detail: ClickEventDetail): Promise<void> {
      await config.client.send(
        new PutEventsCommand({
          Entries: [
            {
              EventBusName: config.eventBusName,
              Source: source,
              DetailType: DETAIL_TYPE,
              Detail: JSON.stringify(detail),
            },
          ],
        }),
      );
    },
  };
}

/** No-op publisher for local/testing wiring where EventBridge is not available. */
export function createNoopPublisher(): ClickEventPublisher {
  return {
    publish: () => Promise.resolve(),
  };
}
