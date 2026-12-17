# PR Summary — Branded Short-Link Redirect Service (v1)

Implements the service in `SPEC.md` end to end: application (build steps 1–6),
infrastructure (step 7), and load-test + docs (step 8). Built in reviewable
milestones, each with an adversarial review and a commit.

## What changed

- **Allowlist validator** (`src/lib/allowlist.ts`) — pure, exhaustively tested
  open-redirect control (§6.1).
- **Slug generator** (`src/lib/slug.ts`) — CSPRNG base62, bias-free (§5.2).
- **Data layer** (`src/data/`) — DynamoDB repository: conditional-put create with
  collision retry, `(org_id, destination_url)` reuse via a **sparse GSI** (B-5),
  get, org-scoped list (validated cursor), disable, best-effort click counter.
- **Redirect handler** (`src/handlers/redirect.ts`) — `GET/HEAD /{slug}` → 302 or
  uniform 404; drops the short-link query string; best-effort click counter +
  EventBridge event (awaited within a short budget, F-1); privacy-safe logging.
- **Admin API** (`src/handlers/admin.ts`, `src/auth/jwt.ts`) — Auth0 M2M JWT
  (issuer/audience/exp/signature/scope), allowlist-enforced create with reuse,
  get, org-scoped list, disable; generic errors; `no-store`.
- **Health** (`src/handlers/health.lambda.ts`) — `GET /-/health` (§4.3).
- **IaC** (`infra/`) — reusable module (table + 2 GSIs, 3 Lambdas, HTTP API,
  throttling, EventBridge→Logs, SSM, per-function IAM, alarms/dashboard), 3 env
  roots (uat/demo → non-prod, prod → prod; D-11), state bootstrap, OIDC deploy
  pipeline with the IAM gate.
- **CI** (`.github/workflows/ci.yml`) — credential-free lint/typecheck/unit+
  integration/audit/`fmt`/`validate`/`tflint`/`checkov`.
- **Load test** (`loadtest/`) and **docs** (`README.md`, `docs/RUNBOOK.md`).

## Privacy / security impact

- **Open redirect (the paramount control):** every destination is validated
  against a per-environment allowlist — https-only, userinfo/port rejected,
  hostname-based (never substring) matching, exact host or single-label wildcard
  (≥2-label suffix), **fail-closed** on empty/misconfigured allowlist. Enforced on
  **every** create; the stored/redirected value is the normalized `href` (B-3);
  the redirect path re-asserts https + no control chars as defense-in-depth. Full
  SPEC §9 negative table covered + extras (IP-literal, punycode, backslash…).
- **Logging redaction:** structured logs carry only truncated IPs (v4 /24, v6
  /48), coarse UA family, slug, org_id, outcome. Never: full IP, JWT/Authorization,
  request body, rejected destination URL, or PII. API Gateway access logs exclude
  the client IP. 90-day retention (§6.4). Generic 4xx/5xx bodies; no internals.
- **IAM scoping:** one role per Lambda, scoped to per-env resource ARNs, **no
  wildcards**, `aws:RequestedRegion` pinned, explicit insecure-transport deny,
  trust policy limited to `lambda.amazonaws.com` + `aws:SourceAccount`. Redirect =
  GetItem+UpdateItem on the table only; admin = item ops + Query on the two
  indexes; health = logs only. Verified with Access Analyzer `ValidatePolicy`
  **and** `simulate-custom-policy` (proves each role authorizes exactly its ops —
  this caught a fail-closed `aws:ResourceTag` bug, B-12).
- **Tenant scoping of list queries:** `list` and reuse are org-scoped by
  `KeyConditionExpression` (not filters); `org_id` is required on list; pagination
  cursors are validated and org-bound; slugs carry no tenant info (§6.6). Admin
  `get`/`disable` are slug-only under the single-trusted-caller model (B-9).

## Testing performed

- **Unit (124):** allowlist positive + full negative table; slug charset/bias;
  repository command shapes, collision retry, reuse-skips-put, cursor validation
  (incl. cross-org rejection); redirect method/regex/302/uniform-404/HEAD/privacy/
  sync-throw/destination-revalidation; JWT valid/expired/no-exp/wrong-aud/wrong-iss/
  bad-sig/alg-pinning/no-client-id; admin auth/scope/create/allowlist/validation/
  get/list/disable/routing; privacy helpers; health.
- **Integration (23, DynamoDB Local):** repository lifecycle + reuse/disable/
  pagination/expiry/collision; redirect over the real repo; admin end-to-end with
  a real jose verifier over a local JWKS.
- **IaC:** `terraform fmt`/`validate` (module + 3 roots + bootstrap) = Success;
  **checkov 96 passed / 0 failed / 116 documented skips**; IAM Access Analyzer
  `ValidatePolicy` = no ERROR/SECURITY_WARNING; `simulate-custom-policy` = each
  role authorizes exactly its operations. All read-only against a sandbox AWS account;
  **no resources created**. `tflint` runs in CI.
- **Load test:** k6 script authored for the §8 burst (5,000 clicks/60s across ≤10
  slugs); **not executed** — it needs a live UAT deploy (never prod).
- Synthetic data only throughout; CI hermetic and credential-free.

## Configuration needed to deploy

- **State backends:** run `infra/bootstrap` once per account (non-prod, prod) to
  create the S3 state bucket + DynamoDB lock table; set the real bucket/table in
  each env `backend.hcl` / deploy secrets.
- **SSM (per env, via tfvars):** `allowlist`, `short_domain`, `auth0/issuer`,
  `auth0/audience`, `auth0/jwks_uri` — non-secret config, no API keys.
- **Auth0:** an M2M application per environment tenant with `links:read` +
  `links:write` scopes; distinct audience per env (`https://{short_domain}/-/api`).
- **Domain/ACM:** register the short domain (Q-1), issue an ACM cert, then set
  `create_custom_domain = true` + `acm_certificate_arn`.
- **GitHub:** OIDC deploy role ARN per environment, `AWS_REGION`, state
  bucket/table secrets; protect the `prod` Environment with required reviewers.

## Known risks & open questions

- **Q-1 (short domain):** not chosen/registered; all envs use `REPLACE-*`
  placeholders and run on the execute-api URL until a domain + ACM exist.
- **WAF / per-IP abuse (B-11):** AWS WAF can't attach to HTTP APIs, so v1 relies
  on stage/route throttling + JWT + enumeration/auth-failure alarms. Per-IP rate
  limiting and admin IP-allowlisting land in the CloudFront phase (Q-7).
- **Admin trust boundary (B-9):** `get`/`disable` are slug-only (no per-org claim
  in the M2M model) — safe for a single trusted caller; add an org condition if
  per-tenant admin callers are ever introduced.
- **Not yet done:** live UAT/demo/prod deploy, the load-test run + attached
  results, and, for SMS use, carrier verification (Q-5). Confirm which account (prod or
  non-prod) your credentials target before any apply, and never apply prod from a
  shared credential.

## Rollback notes (SPEC §11)

The service is additive with no callers to break. **Instant rollback:** the
sending system falls back to full URLs (or halts link inclusion). **Infra
rollback:** `terraform apply` of the previous tagged configuration; DynamoDB data
is not migrated in v1, so rollbacks are schema-safe.

## Deliverables checklist (§12)

- [x] Repo with service code, IaC, tests, CI pipeline
- [x] §6 security controls implemented + covered by tests
- [x] §9 test suites passing with synthetic data only
- [x] Load-test script + operator runbook + README
- [ ] UAT/demo deployed; load-test results attached — **pending live deploy**
- [x] PR summary (this document)
