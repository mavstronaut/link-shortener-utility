# Branded Short-Link Redirect Service — Technical Specification

**Status:** Draft v1 **Purpose:** A self-hosted, branded short-link redirect service that any company or project can deploy on a domain it controls, for links embedded in outbound messages (SMS, email, push). It replaces per-message link-shortening fees from messaging providers and shared public shorteners with a service whose cost scales with links and clicks.

---

## 1\. Problem Statement

Outbound notification messages (SMS especially) need to include a URL. Links are identical across many recipients within an organization and are sent in bursts. Requirements:

- Short, branded links suitable for SMS (carrier and spam filtering penalizes shared public shorteners; links must be on a domain the operator controls).  
- Zero per-message cost. Cost should scale with links created and clicks served, not messages sent.  
- The shortener must NOT sit in the message-send path. Slugs are created once per org/notification and interpolated into messages as precomputed strings.  
- Burst read tolerance: all recipients in an org may click within a short window after a send.

## 2\. Scope

**In scope**

- Public redirect endpoint: `GET https://{SHORT_DOMAIN}/{slug}` → 302 to destination.  
- Internal admin API: create, read, list, disable, and expire short links.  
- Click event logging (privacy-safe) and basic per-slug click counts.  
- Infrastructure as code (Terraform/OpenTofu); three environments — `uat`, `demo` (non-prod account) and `prod` (prod account).

**Out of scope (v1)**

- Analytics dashboard/UI (logs and counters only).  
- Per-recipient unique links.  
- QR codes, link preview customization, vanity slugs chosen by end users.

## 3\. Architecture

```
Recipient click
     │
     ▼
CloudFront (optional, phase 2) 
     │
     ▼
API Gateway (HTTP API) ── WAF rate limiting
     │
     ▼
Redirect Lambda ──► DynamoDB table `short_links` (on-demand)
     │
     └──► Structured click log (CloudWatch) / async counter update
```

- **Runtime:** Node.js 22+ / TypeScript Lambda functions.  
- **Storage:** DynamoDB, on-demand capacity (absorbs click bursts with no capacity planning; the working set is tiny).  
- **IaC:** Terraform / OpenTofu. Keep configurations compatible with both (stay on the shared feature baseline; no post-fork-divergent features). Structure: one reusable service module \+ per-environment root configurations with `tfvars`; remote state per AWS account with state locking; `fmt`/`validate`/`plan` in CI, applies via the deploy pipeline.  
- **Environments:** three — `uat` and `demo` deployed in the **non-prod AWS account** (separate state, separate domains/tables, namespaced resources), `prod` in the **prod account**. No resources shared across environments. All environment-specific values (domain, Auth0 tenant, allowlist, log retention) are input variables, never hardcoded.  
- **Domain:** placeholder `{SHORT_DOMAIN}` (e.g., a short branded domain — see DECISIONS.md D-1). ACM cert, TLS 1.2+, HTTPS only. Port 80 requests receive a redirect to HTTPS only for the apex/health path; slug lookups over plain HTTP are not served destination redirects.

### Why 302 (not 301\)

302 (temporary) prevents browsers and intermediaries from permanently caching the mapping, so links can be disabled or repointed (e.g., if a destination must be taken down for a security reason). Add `Cache-Control: private, max-age=60` to allow brief client caching during click bursts without losing the ability to disable a link promptly.

## 4\. API Design

### 4.1 Public redirect

`GET /{slug}`

- Slug regex: `^[A-Za-z0-9]{8}$`. Anything else → 404 immediately (no DB lookup for malformed input).  
- Lookup slug in DynamoDB.  
  - Found, `status=active`, not expired → `302 Location: {destination_url}` \+ `Cache-Control: private, max-age=60`.  
  - Not found / disabled / expired → `404` with a static, generic branded page ("This link is no longer available."). Identical response for all three cases — do not reveal whether a slug ever existed.  
- No cookies set. No query parameters read or forwarded. Request query strings on the short link are dropped, not appended to the destination.  
- `HEAD` supported (some SMS clients/link scanners issue HEAD); same semantics, no body.  
- All other methods → 405\.

### 4.2 Admin API (internal only)

Base path `/-/api/v1` (the `/-/` prefix cannot collide with the slug regex).

**Auth:** Auth0 machine-to-machine JWT (client-credentials), validated for issuer, audience, expiry, and signature via JWKS. The Auth0 tenant differs per environment (three tenants in use), so issuer URL, audience, and JWKS URL are per-environment configuration — never hardcoded, never falling back to a default tenant. A token minted by one environment's tenant must fail validation in every other environment (distinct audiences per environment, e.g. `https://{env short domain}/-/api`). Required scopes:

| Scope | Grants |
| :---- | :---- |
| `links:write` | create, disable |
| `links:read` | get, list |

Additionally restrict the admin routes at the network layer where feasible (WAF IP allowlist for office/VPC NAT ranges, or private API Gateway if callers are all in-VPC). Defense in depth: JWT is required even if network-restricted.

**Endpoints:**

- `POST /-/api/v1/links`  
  - Body: `{ "destination_url": string, "org_id": string, "description"?: string, "expires_at"?: ISO8601 }`  
  - Validates destination against the **destination allowlist** (see §6.1). Rejects otherwise with 422 and a machine-readable error code — never echo the rejected URL back in logs.  
  - Generates slug (see §5.2), writes item with conditional put (`attribute_not_exists(slug)`); on the rare collision, regenerate and retry (max 3).  
  - Idempotency: if an active link already exists for the same `(org_id, destination_url)` pair and the caller passes `"reuse_existing": true` (default true), return the existing link instead of minting a new one. This makes the "one link per org per notification" pattern automatic.  
  - Returns `201` (or `200` on reuse): `{ "slug", "short_url", "destination_url", "org_id", "expires_at", "created_at" }`.  
- `GET /-/api/v1/links/{slug}` → link metadata \+ click count.  
- `GET /-/api/v1/links?org_id={org_id}` → paginated list for an org (GSI query). `org_id` is required; there is no unscoped "list everything" endpoint in v1.  
- `POST /-/api/v1/links/{slug}/disable` → sets `status=disabled`. Disabling is preferred over deletion (audit trail). No hard-delete endpoint in v1.

All admin responses set `Cache-Control: no-store`.

### 4.3 Health

`GET /-/health` → 200 static (no dependencies touched), for uptime checks. No version/commit info exposed.

## 5\. Data Model

### 5.1 DynamoDB table `short_links`

| Attribute | Type | Notes |
| :---- | :---- | :---- |
| `slug` (PK) | S | 8-char base62 |
| `destination_url` | S | Validated against allowlist at write time |
| `org_id` | S | Tenant identifier; opaque internal ID, never derived from or exposed in the slug |
| `status` | S | `active` | `disabled` |
| `created_at` | S | ISO8601 |
| `created_by` | S | Auth0 client ID of the creating service |
| `description` | S | Optional operator note. Must not contain customer PII — document this in the API docs |
| `expires_at_epoch` | N | Optional; DynamoDB TTL attribute |
| `click_count` | N | Best-effort counter (see §7) |

**GSI:** `org_id-index` on `org_id` (PK) \+ `created_at` (SK) for per-org listing.

DynamoDB TTL deletion is lazy (can lag by up to \~48h), so the redirect Lambda must also check `expires_at_epoch` at read time — TTL is cleanup, not enforcement.

### 5.2 Slug generation

- 8 characters, base62 `[A-Za-z0-9]`, generated with a CSPRNG (`crypto.randomBytes` mapped without modulo bias).  
- \~62^8 ≈ 2.1×10^14 keyspace: non-enumerable and collision-safe at our volumes; conditional put guards the residual risk.  
- Never sequential, never derived from `org_id`, timestamps, or destination — one org's link must not be guessable from another's (tenant-isolation requirement).  
- Maintain a small reserved-prefix denylist (`-`, `health`, etc. are excluded by the regex already; keep the check anyway as belt-and-braces).

## 6\. Security Requirements (blocking — build fails review if unmet)

### 6.1 Destination allowlist — no open redirect

The single most important control. The service must only redirect to destinations whose host matches a configured allowlist of operator-controlled domains (exact hosts or explicit subdomain patterns, e.g. `app.example.com`, `*.alerts.example.com`). Validation rules:

- Parse with the WHATWG URL parser; reject anything that fails to parse.  
- Scheme must be `https:` exactly. Reject `javascript:`, `data:`, `http:`, protocol-relative, and userinfo (`user@host`) forms.  
- Host match is against the parsed hostname, not a substring of the URL string (`evil.com/app.example.com` and `app.example.com.evil.com` must both fail).  
- Allowlist lives in configuration (SSM Parameter Store), not code, and changes to it are deployments/param changes with audit trail — not an API surface. It is per-environment, for example: **prod → `app.example.com`**, **uat → `uat.example.com`**, **demo → `demo.example.com`**. An environment's allowlist contains only its own host — a uat short link must not be able to point at prod.  
- Stored destination URLs may include query parameters set at creation time (e.g., a message channel `source=sms`/`email`, or a reference id the destination application uses to route the recipient). These are validated as part of the full URL at write time and preserved verbatim on redirect. This does not change §4.1: query strings arriving on the *short link* itself are still dropped, never merged into the destination.

An open redirect on a trusted branded domain is a phishing amplifier against the operator's own users; treat any allowlist bypass found in testing as a release blocker.

### 6.2 Secrets & configuration

- No secrets in code, tests, fixtures, IaC values, or logs. Auth0 domain/audience and the allowlist come from SSM Parameter Store / environment configuration; there are no static API keys in v1 (JWT only).  
- JWKS fetched from Auth0 and cached with sensible TTL; signature validation must not be disabled in any environment, including tests (tests use a locally generated key pair and a stubbed JWKS endpoint).

### 6.3 Least-privilege IAM (tag-based, condition-hardened)

Policies must be tightly scoped using the full IAM feature set, not just action/resource lists. **The implementing agent must verify policy syntax against the AWS Service Authorization Reference** (the authoritative per-service list of actions, resource ARN formats, and supported condition keys) rather than writing actions or condition keys from memory — an unsupported condition key on an action silently fails open or breaks the policy, and both are unacceptable here. Every action and condition key used must be confirmed to exist and to support the resource/condition combination in that reference.

**Tagging standard (applied to every resource via a Terraform default-tags block):**

| Tag | Value |
| :---- | :---- |
| `service` | `shortlink` |
| `environment` | `prod` | `uat` | `demo` |
| `data-classification` | `operational` |
| `managed-by` | `terraform` |

**Role and policy requirements:**

- One IAM role per Lambda function; no shared execution roles.  
- Redirect role: `dynamodb:GetItem` \+ `dynamodb:UpdateItem` on the table ARN only (not the GSI — reads never go through the index on this path). Admin role: `dynamodb:GetItem`, `PutItem`, `UpdateItem`, `Query` on table \+ `org_id-index` ARNs only.  
- Condition hardening on every policy statement where the Service Authorization Reference confirms support: `aws:ResourceTag/service = shortlink` and `aws:ResourceTag/environment = {env}` so a role can never touch a resource outside its service/environment even if an ARN is fat-fingered; `aws:RequestedRegion` pinned to the deployment region.  
- SSM access scoped by path: `ssm:GetParameter`/`GetParameters` on `arn:...:parameter/shortlink/{env}/*` only, with `kms:Decrypt` restricted via `kms:ViaService` to SSM in-region if a CMK is used.  
- Explicit `Deny` statement on each role for any action where `aws:SecureTransport = false`.  
- No `*` in actions or resources anywhere; no inline trust-policy wildcards (`lambda.amazonaws.com` principal only, with `aws:SourceAccount` condition on the trust policy).  
- **Validation gates:** IAM policy documents are rendered as JSON in the Terraform module and checked in CI by checkov/tflint static analysis; the deploy pipeline additionally runs IAM Access Analyzer policy validation (`ValidatePolicy`) against every policy document and fails on `ERROR`/`SECURITY_WARNING` findings. (CI test jobs remain AWS-credential-free; Access Analyzer validation runs only in the credentialed deploy stage.)

### 6.4 Logging & privacy

Click and admin logs are operational data and treated as sensitive:

- Structured JSON logs. Click log fields: timestamp, slug, org\_id, outcome (`redirected|not_found|disabled|expired`), coarse user-agent family, and a **truncated** client IP (IPv4 /24, IPv6 /48) — never the full IP.  
- Never log: full destination URLs on rejection paths, JWTs or Authorization headers, request bodies, full IPs, phone numbers, or any customer PII.  
- Log retention: 90 days (configurable), matching the operational need only.  
- Error handling: all 4xx/5xx responses are generic; no stack traces, framework banners, or internal identifiers in any response body or header.

### 6.5 Abuse & availability controls

- WAF rate limiting on the redirect path, tuned to survive legitimate bursts (see §8) while blunting scraping/enumeration: e.g., per-IP rate rule well above expected per-user click rates.  
- 404s are cheap by design (regex reject before DB); log aggregate 404 rates and alarm on sustained enumeration patterns.  
- Admin API: stricter WAF rate rule \+ auth failures alarmed.

### 6.6 Tenant isolation

- `org_id` is required on create and on list; list queries are always scoped to a single org.  
- Slugs carry no tenant information. The redirect path itself is unauthenticated by design; anything sensitive lives behind auth at the destination, never in the link.

## 7\. Click Counting & Analytics Events

Best-effort, bounded: the redirect response must not meaningfully wait on counter or event durability. After the response is formed, the counter update and the event publish start concurrently and are awaited inside the invocation (Lambda freezes the execution environment once the handler returns, so un-awaited work can be paused or lost), raced against a short time budget (default 50 ms, `telemetryBudgetMs`). If the budget runs out the response is returned anyway and a `click_telemetry_timeout` warning is logged; failures are logged (`click_count_failed`, `click_event_failed`) and never change the response.

- Increment `click_count` via `UpdateItem` (ADD); failures logged, not surfaced.  
- Emit a click event to the environment's EventBridge bus: `source: "shortlink"`, `detail-type: "link.clicked"`, detail `{ slug, org_id, outcome, timestamp, ua_family }` — same privacy rules as logs (truncated/absent IP, no PII). Downstream analytics consume events instead of parsing logs.

**Attribution note (important for analytics planning):** because links are shared per org, a click event tells you *someone in that org clicked, and when* — it cannot identify *which individual*. Per-individual attribution requires either (a) per-recipient unique slugs (a v2 option: one `PutItem` per recipient per notification — cheap and the keyspace supports it, but the sending system must mint N links per burst instead of 1), or (b) attribution at the destination: if the landing page is behind login, the application's own analytics identify the individual after the redirect, and this service stays simple. Option (b) is the recommended default.

## 8\. Non-Functional Requirements

- **Latency:** p95 redirect ≤ 120 ms warm (excluding cold starts); keep the redirect Lambda dependency-light to minimize cold-start impact.  
- **Burst profile to design/test for:** 5,000 clicks within 60 seconds against ≤ 10 distinct slugs (large-org notification fan-out). DynamoDB on-demand \+ stateless Lambda handles this; the load test in §9 verifies.  
- **Availability target:** 99.9%. The service is in the *click* path of message links, not the *send* path — but a dead redirect during an urgent notification still strands recipients, so alarms page.  
- **Cost envelope:** expected \< $5/month at current volumes (Lambda \+ DynamoDB on-demand \+ API GW). No fixed instances.

## 9\. Testing Requirements

All tests use **synthetic data only** — fabricated org IDs (`org_test_*`), example.com-family destinations added to a test allowlist, generated phone-number-free fixtures. No production data, exports, or real customer identifiers anywhere, including in fixtures committed to the repo.

- **Unit:** slug generation (charset, length, distribution sanity, no modulo bias), allowlist validator (positive \+ the full negative table below), expiry logic, JWT validation (valid, expired, wrong audience, wrong issuer, bad signature, missing scope).  
- **Allowlist negative table (minimum):** `http://` downgrade, `javascript:` URI, `data:` URI, userinfo trick (`https://app.example.com@evil.com`), suffix trick (`https://app.example.com.evil.com`), substring trick (`https://evil.com/app.example.com`), unicode/punycode homograph of an allowlisted host, protocol-relative `//evil.com`, malformed URL.  
- **Integration:** run against DynamoDB Local (or LocalStack) in CI — hermetic, deterministic, no AWS account access from CI test jobs, no real network calls (JWKS stubbed).  
- **Load test (pre-prod, uat only):** the §8 burst profile via k6 or artillery; assert p95 and zero 5xx.  
- **CI:** lint, type-check, unit \+ integration, dependency audit (`npm audit`/OSV), and IaC checks: `terraform fmt -check`, `validate`, `tflint`, and checkov (or trivy config scan) including the rendered IAM policy documents. CI must be green before review.

## 10\. Observability

- CloudWatch dashboards: redirect count, 404/disabled/expired rates, p50/p95 latency, Lambda errors, DynamoDB throttles (should be zero on on-demand), WAF blocks.  
- Alarms (page): 5xx rate \> 1% over 5 min; p95 \> 500 ms over 10 min; any DynamoDB throttling. Alarms (ticket): sustained 404 enumeration pattern; admin auth-failure spike.

## 11\. Rollout & Rollback

1. Deploy to **uat** (non-prod account); run integration \+ load tests; manual smoke of redirect, disable, expiry.  
2. Deploy to **demo** (non-prod account) — exercises the multi-environment configuration for real (different domain, Auth0 tenant, allowlist) before prod.  
3. Prod deploy of infrastructure with the domain live but **no links referenced in production messages yet**.  
4. Create first production links for one internal/test org; for SMS use, verify end-to-end from real handsets on at least two carriers (deliverability check for the new domain).  
5. Enable per-org rollout in the message-sending system (out of this repo's scope; the sender just interpolates precomputed URLs).  
6. **Rollback:** the sending system falling back to full URLs (or halting link inclusion) is the instant rollback path — the redirect service is additive and has no callers to break. Infrastructure rollback \= `terraform apply` of the previous tagged configuration; DynamoDB data is not migrated in v1 so rollbacks are schema-safe.

## 12\. Deliverables Checklist (Definition of Done)

- [ ] Repo with service code, IaC, tests, and CI pipeline as specified  
- [ ] All §6 security requirements implemented and covered by tests  
- [ ] §9 test suites passing in CI with synthetic data only  
- [ ] UAT deployed (non-prod account); load test results attached; demo environment deployed to prove per-environment configuration  
- [ ] README: architecture summary, config parameters (per environment), runbook (create/disable a link, respond to enumeration alarm, rotate an Auth0 client)  
- [ ] PR summary includes: what changed, privacy/security impact, testing performed, configuration needs (SSM params per env, Auth0 apps in each tenant, domain/ACM), risks, and rollback notes

