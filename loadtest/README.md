# Load test

`k6-redirect-burst.js` exercises the SPEC.md §8 burst profile — **5,000 clicks
within 60 seconds across ≤ 10 distinct slugs** — and asserts warm p95 latency
and **zero 5xx** (§9).

## ⚠️ UAT only — never prod

Per SPEC.md §9/§11 the load test runs against **UAT** (non-prod account) only.
It does **not** create any AWS resources; it only sends HTTP traffic to whatever
`BASE_URL` you give it (which does incur normal request/scaling cost on that
environment). Do not point it at the prod account.

## Prerequisites

1. UAT deployed (see `infra/`), and its `api_endpoint` (or custom domain) known.
2. A handful (≤ 10) of **active** test links created via the admin API for a
   test org (`org_test_*`) pointing at destinations on that environment's
   allowlist. Collect their slugs.

## Run

```bash
BASE_URL=https://<uat-api-endpoint> \
SLUGS=AbCd1234,EfGh5678,IjKl9012 \
k6 run loadtest/k6-redirect-burst.js

# Optional: override the p95 threshold (ms)
P95_MS=500 BASE_URL=... SLUGS=... k6 run loadtest/k6-redirect-burst.js
```

The run passes when all thresholds hold: `http_req_duration p(95) < P95_MS`,
`http_req_failed rate < 1%`, `server_errors_5xx == 0`, and `checks > 99%`
(every response is a `302` with a `Location`). Attach the k6 summary to the
UAT sign-off (§12).
