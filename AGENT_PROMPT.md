# Agent Build Prompt — Branded Short-Link Redirect Service

You are a senior engineer implementing a small, security-critical service in this repository. The authoritative requirements are in `SPEC.md` (same directory). Open questions and locked decisions are in `DECISIONS.md`. Read both fully before writing code. Where this prompt and SPEC.md conflict, SPEC.md wins.

## Mission

Build a branded short-link redirect service: a public `GET /{slug}` → 302 redirect endpoint backed by DynamoDB, plus an authenticated internal admin API to create/read/list/disable links. Links are embedded in outbound messages (SMS, email, push) sent in bursts; the service is never called during message sending, only when recipients click.

## Ground rules (non-negotiable)

1. **Security requirements in SPEC.md §6 are blocking.** The destination allowlist (§6.1) is the most important control in the codebase — an open-redirect bypass is a release blocker. Implement it as a small, pure, exhaustively unit-tested module.  
2. **No secrets anywhere** — not in code, tests, fixtures, IaC, commit history, or logs. Configuration comes from SSM Parameter Store / environment variables; document every parameter in the README.  
3. **Synthetic test data only.** Fabricated org IDs and example.com-family destinations. Never reference real customer, org, or phone data. CI must be hermetic: DynamoDB Local/LocalStack, stubbed JWKS, no outbound network.  
4. **Least privilege everywhere:** one IAM role per Lambda, action- and resource-scoped with tag-based conditions per SPEC.md §6.3, no wildcards. `uat`/`demo` (non-prod account) and `prod` (prod account) are fully separate deployments with no shared resources.  
5. **Privacy-safe logging:** structured JSON; truncated IPs only (v4 /24, v6 /48); never log Authorization headers, JWTs, request bodies, rejected destination URLs, or full IPs. Generic error responses — no stack traces or internals in any response.  
6. **Small, reviewable commits** following existing repo style/conventions (lint config, directory layout, package manager). Apply the SPEC.md §6.3 tagging standard to every AWS resource via a Terraform default-tags block.

## Stack

- TypeScript, Node.js 20+ Lambda handlers (keep the redirect handler dependency-light — no heavy frameworks on the hot path)  
- API Gateway HTTP API \+ AWS WAF  
- DynamoDB on-demand, table \+ GSI per SPEC.md §5  
- Terraform / OpenTofu for IaC — one reusable module \+ per-environment roots (`uat`, `demo` → non-prod account; `prod` → prod account) with `tfvars`; remote state with locking; keep configurations compatible with both TF and OpenTofu (shared feature baseline only)  
- IAM per SPEC.md §6.3: tag-based conditions, per-function roles, explicit denies. **Verify every action and condition key against the AWS Service Authorization Reference before using it** — do not write IAM syntax from memory; an unsupported action/condition-key pairing is a bug even if `terraform apply` accepts it  
- Auth0 M2M JWT validation on admin routes (issuer, audience, exp, signature via cached JWKS, scope checks) — tenant/issuer/audience/JWKS URL are per-environment inputs; three tenants exist, none may be hardcoded or defaulted  
- Vitest (or repo-standard test runner) \+ DynamoDB Local for integration tests; k6 or artillery script for the load profile in SPEC.md §8

## Build order (each step \= reviewable PR-sized unit, tests included)

1. **Scaffold \+ CI:** repo layout, lint/type-check, unit test harness, CI pipeline (lint, typecheck, test, dependency audit, `terraform fmt -check`/`validate`, tflint, checkov). Empty-but-green.  
2. **Allowlist validator module** with the full negative test table from SPEC.md §9. Pure function, no I/O. Per-environment allowlist values arrive via config; tests use a synthetic test allowlist.  
3. **Slug generator** (CSPRNG base62, 8 chars, bias-free) with distribution/charset tests.  
4. **Data layer:** DynamoDB item model, conditional-put create with collision retry, get, org-scoped query, disable, expiry check. Integration tests on DynamoDB Local.  
5. **Redirect handler:** slug regex gate → lookup → 302/404 semantics per SPEC.md §4.1, including HEAD, method handling, cache headers, uniform 404 for missing/disabled/expired, fire-and-forget click counter \+ EventBridge click event (SPEC.md §7), privacy-safe click log.  
6. **Admin API:** JWT middleware (JWKS stub in tests; issuer/audience/JWKS URL injected per environment), create with allowlist enforcement \+ `(org_id, destination_url)` reuse semantics, get, list (org-scoped only), disable. `Cache-Control: no-store`.  
7. **IaC:** Terraform module (table, functions, HTTP API routes, WAF rules, EventBridge bus/rule, alarms/dashboards, SSM parameters, IAM per SPEC.md §6.3 with Service-Authorization-Reference-verified policies) \+ three environment roots (`uat`, `demo`, `prod`; non-prod vs prod account split), ACM/domain wiring behind an input variable (domain may not exist yet — see DECISIONS.md Q-1). Include the Access Analyzer `ValidatePolicy` gate in the deploy pipeline definition.  
8. **Load test script \+ runbook \+ README**, including the operator runbook items from SPEC.md §12.

Do not skip ahead: the allowlist and slug modules must exist with passing tests before any handler code uses them.

## Acceptance criteria

- All SPEC.md §12 checklist items complete.  
- `GET /{slug}` behavior matches §4.1 exactly, verified by integration tests, including the "identical 404 for missing/disabled/expired" property.  
- Every entry in the §9 allowlist negative table has a failing-input test, and all pass.  
- Zero secrets detected by a secret-scan pass over the final diff; zero tflint/checkov/audit high findings (or documented, justified suppressions); IAM policies pass Access Analyzer validation in the deploy pipeline with no `ERROR`/`SECURITY_WARNING` findings.  
- CI green, hermetic, deterministic (run twice to confirm no flakes).

## Final summary requirements

When you finish, produce a summary containing: what changed; privacy/security impact (explicitly cover the allowlist, logging redaction, IAM scoping, tenant scoping of list queries); testing performed (unit, integration, load, negative security cases); configuration needed to deploy (SSM parameters, Auth0 application \+ scopes, domain/ACM prerequisites); known risks and open questions; and rollback notes (per SPEC.md §11 — the service is additive; sender-side fallback to full URLs is the instant rollback).

## If blocked

If a SPEC.md requirement is ambiguous or conflicts with repo conventions, do not guess on security-relevant behavior — record the question in DECISIONS.md under "Open questions raised during build," choose the more restrictive interpretation, and continue.  
