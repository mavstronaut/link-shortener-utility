# Roadmap — improvements for the next iteration

v1 (steps 1–8) is complete and validated but has never been deployed. A later
review found the items below. They are recorded here so whoever picks the
project up next starts from them. Only an interim fix for F-1 is implemented so
far; everything else is still open. Numbering is `F-n`
to keep it separate from the locked decisions (`D-n`), open questions (`Q-n`)
and build notes (`B-n`) in [DECISIONS.md](../DECISIONS.md).

## F-1. Click telemetry can be lost after the redirect returns (interim fix in)

**Status.** Option 1 (bounded await) is implemented as an interim fix.
Option 2 (log-derived telemetry) is still the preferred next step.

**What happened before the fix.** `src/handlers/redirect.ts` started the
`click_count` `UpdateItem` and the EventBridge `link.clicked` publish with
`fireAndForget()` and returned the 302 without awaiting them (SPEC §7, B-7).
In Lambda, the
execution environment is frozen as soon as the handler's promise resolves.
Work still pending at that point is paused: it resumes on the next invocation
of that same environment, or never runs if the environment is reclaimed. The
last clicks served by each environment in a burst are the most likely to be
delayed or dropped, so counts and events under-report exactly when traffic
peaks. Unit and integration tests can't show this because they don't freeze
the process.

**Options.**

1. _Await with a short budget (implemented, interim)._ `Promise.allSettled`
   over both tasks, raced against a timeout (`telemetryBudgetMs`, default
   50 ms, timer always cleared), so the response waits briefly and the work
   finishes inside the invocation. Failures still log `click_count_failed` /
   `click_event_failed`; a budget overrun logs `click_telemetry_timeout` with
   the tasks still pending, and the response is returned unchanged. Keeps the
   current pipeline but adds up to the budget in latency to every matched
   redirect, and a task that overruns the budget can still be frozen
   mid-flight, so the timeout warning is worth watching after deploy.
2. _Derive telemetry from the click log (preferred next step)._ The handler already writes
   one structured JSON click log line per request, synchronously, with the same
   fields as the event. Drop the counter and EventBridge calls from the hot path
   and build counts and events from CloudWatch Logs (a subscription filter to a
   small Lambda or Firehose, or an embedded-metric-format line for per-org
   counts). Removes two network calls and one DynamoDB write per click, and the
   redirect role no longer needs `UpdateItem`. Counts become eventually
   consistent rather than per-item.

**Touches:** `src/handlers/redirect.ts`, `src/services/events.ts`, SPEC §7,
B-7, the redirect IAM role, `infra/modules/shortlink` (log subscription).

## F-2. Serve redirects at the edge with CloudFront Functions + KeyValueStore

**Why.** The design burst (5,000 clicks in 60 s, SPEC §8) is exactly when Lambda
scales out and pays cold starts, and the p95 target excludes them. A CloudFront
Function reading slug → destination from CloudFront KeyValueStore answers at the
edge in under a millisecond with no Lambda or DynamoDB read on the hot path. It
also gives the service a CloudFront distribution from day one, so WAF rate
limiting and admin IP allowlisting (deferred by B-11 / Q-7) can attach, and the
cost per click drops.

**Trade-offs.**

- KeyValueStore is limited to 5 MB in total, with small per-value limits. That
  fits a working set of active links per org and notification, not an archive.
  DynamoDB stays the system of record; the admin API writes there and syncs
  active links to the store, removing them on disable or expiry.
- A change propagates to all edge locations within seconds rather than taking
  effect on the next read, which is still within the 60 s private-cache window
  of D-2.
- Click telemetry moves to CloudFront logs (standard or real-time), which also
  resolves F-1 for the redirect path.
- The uniform-404, slug-shape and https re-check rules move into the function
  and need their own tests.

**Touches:** D-7, B-11, Q-7, SPEC §3, §6.5, §7, §10; new CloudFront and
KeyValueStore resources; a sync step in the admin create/disable path.

## F-3. Use API Gateway IAM authorization for the admin API instead of Auth0

**Why.** The admin API has a single trusted internal caller with global scopes
(B-9). Three Auth0 tenants and M2M apps (D-8, Q-2) are a lot of moving parts for
that, and they are one of the blockers to going live. HTTP API routes support
IAM authorization natively: the sending system signs requests with SigV4 using
its own role, and a resource-level policy grants `execute-api:Invoke` on the
`/-/api/*` routes to that role only. Read and write separation can use two roles
(or two route groups) in place of the `links:read` / `links:write` scopes.

**Trade-offs.** The caller needs AWS credentials (fine if the sender runs in
AWS, awkward otherwise). `created_by` would come from the caller's IAM
principal ARN instead of the token's `azp`. JWT validation code and JWKS
configuration go away; cross-environment isolation comes from account and role
separation (D-11) rather than per-tenant issuers.

**Touches:** D-8, B-8, B-9, Q-2, `src/auth/jwt.ts`, `src/handlers/admin.ts`,
SPEC §4.2 and §6.2, `infra/modules/shortlink/apigw.tf`, SSM config.

## Also worth doing

- **Deploy uat early.** Nothing has been applied and the k6 burst test has never
  run. Deploying uat as soon as the redirect path works would have tested cold
  starts, IAM and routing against real AWS rather than in simulation.
