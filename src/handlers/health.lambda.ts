/**
 * Health endpoint: `GET /-/health` → 200 static (SPEC.md §4.3).
 *
 * Touches no dependencies (no DB, no SSM) so it reflects only whether the
 * function itself is serving. Exposes no version/commit/build info.
 */

import type { APIGatewayProxyStructuredResultV2 } from 'aws-lambda';

export function handler(): Promise<APIGatewayProxyStructuredResultV2> {
  return Promise.resolve({
    statusCode: 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    body: JSON.stringify({ status: 'ok' }),
  });
}
