# Link Shortener

Branded short-link redirect service for any company or project — a public
`GET /{slug}` → 302 redirect backed by DynamoDB, plus an authenticated internal
admin API to create, read, list, and disable links. It is built for links
embedded in outbound messages (SMS, email, push) sent to many recipients at once;
the service is **never** in the message-send path, only in the click path.

Authoritative design: **[SPEC.md](./SPEC.md)**. Decision log:
**[DECISIONS.md](./DECISIONS.md)** (locked decisions + build notes B-1…B-12).
Operator procedures: **[docs/RUNBOOK.md](./docs/RUNBOOK.md)**.
Improvements for the next iteration: **[docs/ROADMAP.md](./docs/ROADMAP.md)**
(F-1…F-3).

> **Status:** application (steps 1–6) and IaC (step 7) complete and validated;
> load-test script + docs (step 8) in place. No environment is deployed yet and
> no AWS resources have been created — the IaC is a validated proof-of-concept.
> Going live is blocked on the short domain (Q-1), Auth0 tenants/apps, and the
> per-account state backends (see below).

## Architecture

```
Recipient click
     │  GET https://{SHORT_DOMAIN}/{slug}
     ▼
API Gateway (HTTP API)  ──stage/route throttling (B-11: WAF at CloudFront, Q-7)
     │
     ├─ ANY /{slug}            → redirect Lambda ─► DynamoDB GetItem/UpdateItem
     │                                            └► EventBridge link.clicked ─► CloudWatch Logs
     ├─ GET /-/health          → health Lambda (no dependencies)
     └─ ANY /-/api/{proxy+}    → admin Lambda (Auth0 M2M JWT + scopes)
                                             └► DynamoDB (table + 2 GSIs)
```

- **Runtime:** Node.js 22 / TypeScript Lambdas (redirect kept dependency-light).
- **Storage:** DynamoDB on-demand; table `shortlink-{env}-links` + `org_id-index`
  (per-org listing) + sparse `active-reuse-index` (exact-match reuse, B-5).
- **Auth:** Auth0 machine-to-machine JWT on the admin API (issuer/audience/JWKS
  per environment, no defaults); redirect path unauthenticated by design.
- **IaC:** Terraform / OpenTofu — one module + per-env roots; per-function IAM
  validated by Access Analyzer `ValidatePolicy` **and** `simulate-custom-policy`.

## Endpoints

| Method       | Path                             | Auth          | Purpose                                                      |
| :----------- | :------------------------------- | :------------ | :----------------------------------------------------------- |
| `GET`/`HEAD` | `/{slug}`                        | none          | 302 to destination; uniform 404 for missing/disabled/expired |
| `GET`        | `/-/health`                      | none          | 200 static health                                            |
| `POST`       | `/-/api/v1/links`                | `links:write` | create (allowlist-enforced; idempotent reuse)                |
| `GET`        | `/-/api/v1/links/{slug}`         | `links:read`  | get metadata + click count                                   |
| `GET`        | `/-/api/v1/links?org_id=…`       | `links:read`  | org-scoped list (paginated)                                  |
| `POST`       | `/-/api/v1/links/{slug}/disable` | `links:write` | disable (no hard delete)                                     |

## Development

```bash
npm ci
npm run lint       # eslint (type-checked)
npm run format     # prettier --check
npm run typecheck  # tsc --noEmit
npm test           # vitest unit tests (hermetic, no Docker)
npm run bundle     # esbuild -> dist/{redirect,admin,health}.lambda.js (Lambda artifact)
npm run audit      # npm audit --audit-level=high
```

### Integration tests (DynamoDB Local)

```bash
docker run -d --name ddb-local -p 8000:8000 amazon/dynamodb-local:latest
DYNAMODB_ENDPOINT=http://localhost:8000 npm run test:integration
docker rm -f ddb-local
```

CI (`.github/workflows/ci.yml`) runs lint, typecheck, unit + integration
(DynamoDB Local service container), dependency audit, and the IaC checks
(`terraform fmt`/`validate`, `tflint`, `checkov`) — all credential-free (§9).

## Infrastructure & deploy

See **[infra/README.md](./infra/README.md)**. Deploys run via
`.github/workflows/deploy.yml` (OIDC; the IAM Access Analyzer +
`simulate-custom-policy` gate runs in that credentialed stage). `terraform apply`
has not been run; a custom domain is attached only once the short domain exists.

## Configuration (per environment, from SSM `/shortlink/{env}/*`)

Non-secret config only — there are no static API keys in v1 (JWT only, §6.2).

| Key                                  | uat               | demo               | prod              |
| :----------------------------------- | :---------------- | :----------------- | :---------------- |
| destination `allowlist`              | `uat.example.com` | `demo.example.com` | `app.example.com` |
| `short_domain`                       | pending Q-1       | pending Q-1        | pending Q-1       |
| `auth0/issuer`,`audience`,`jwks_uri` | uat tenant        | demo tenant        | prod tenant       |
| AWS account                          | non-prod          | non-prod           | prod              |

To deploy an environment you also need: the per-account state backend (see
`infra/bootstrap`), an Auth0 M2M application with `links:read`/`links:write`
scopes in that env's tenant, and — for a custom domain — a registered short
domain with an ACM certificate.

## Security & privacy posture

- **No open redirect:** every destination is validated against a per-environment
  allowlist (https-only, hostname-based, exact host or single-label wildcard,
  fail-closed) — `src/lib/allowlist.ts`, enforced on every create.
- **Privacy-safe telemetry:** truncated IPs only (v4 /24, v6 /48), coarse UA
  family, no PII/JWTs/bodies/rejected-URLs in logs; 90-day retention (§6.4).
- **Tenant isolation:** list/reuse are org-scoped by key condition; slugs carry
  no tenant info (§6.6).
- **Least privilege:** one IAM role per Lambda, scoped to per-env resource ARNs,
  no wildcards, insecure-transport deny; verified with `simulate-custom-policy`.
- **No secrets in the repo;** synthetic test data only; CI hermetic.

## Load test

`loadtest/k6-redirect-burst.js` — the §8 burst profile (5,000 clicks/60s across
≤10 slugs). **UAT only, never prod.** See `loadtest/README.md`.

## License

[MIT](./LICENSE)
