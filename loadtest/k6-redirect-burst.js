// k6 load test for the redirect burst profile (SPEC.md §8, §9).
//
// Models a large-org notification fan-out: 5,000 clicks within 60 seconds spread
// across <= 10 distinct slugs. Asserts p95 latency and ZERO 5xx (§9).
//
// UAT ONLY (SPEC.md §9 / §11). Never run against prod. Requires a deployed
// environment and pre-created ACTIVE test links. Nothing here creates AWS
// resources — it only generates traffic against whatever BASE_URL you pass.
//
// Run:
//   BASE_URL=https://<uat-execute-api-or-domain> \
//   SLUGS=AbCd1234,EfGh5678,... \
//   k6 run loadtest/k6-redirect-burst.js

import http from 'k6/http';
import { check } from 'k6';
import { Counter } from 'k6/metrics';
import { SharedArray } from 'k6/data';

const serverErrors = new Counter('server_errors_5xx');

const BASE_URL = (__ENV.BASE_URL || '').replace(/\/+$/, '');
const P95_MS = Number(__ENV.P95_MS || 500);

const slugs = new SharedArray('slugs', () => {
  if (!BASE_URL) throw new Error('BASE_URL is required');
  const list = (__ENV.SLUGS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (list.length === 0) throw new Error('SLUGS is required (<=10 active slugs, comma-separated)');
  return list;
});

export const options = {
  scenarios: {
    burst: {
      executor: 'constant-arrival-rate',
      rate: 5000, // 5,000 iterations...
      timeUnit: '60s', // ...across 60 seconds (SPEC.md §8)
      duration: '60s',
      preAllocatedVUs: 100,
      maxVUs: 300,
    },
  },
  thresholds: {
    // Warm p95 target (excludes cold starts). Zero 5xx (§9).
    http_req_duration: [`p(95)<${P95_MS}`],
    http_req_failed: ['rate<0.01'],
    server_errors_5xx: ['count==0'],
    checks: ['rate>0.99'],
  },
};

export default function () {
  const slug = slugs[Math.floor(Math.random() * slugs.length)];
  // redirects: 0 — we measure the redirect service, not the destination.
  const res = http.get(`${BASE_URL}/${slug}`, { redirects: 0 });
  if (res.status >= 500) serverErrors.add(1);
  check(res, {
    'status is 302': (r) => r.status === 302,
    'has Location header': (r) => Boolean(r.headers['Location']),
  });
}
