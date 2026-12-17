# Operator Runbook — Branded Short-Link Redirect Service

Operational procedures for the short-link service. See `SPEC.md` for the full
design and `DECISIONS.md` for locked decisions and build-time notes (B-1…B-12).

All examples use synthetic placeholders. Replace `{ENV}` with `uat` / `demo` /
`prod`, `{SHORT_DOMAIN}` with the environment's short domain, and
`{API_BASE}` with either the custom domain (`https://{SHORT_DOMAIN}`) or the
execute-api URL from the `api_endpoint` Terraform output.

---

## 1. Prerequisites for admin calls (get an M2M token)

The admin API requires an Auth0 machine-to-machine access token
(client-credentials). Scopes: `links:write` (create/disable), `links:read`
(get/list). The token is a bearer credential — never log or paste it into
tickets.

```bash
# Uses the env's Auth0 tenant. Client ID/secret belong to the M2M application.
TOKEN=$(curl -s --request POST \
  --url "https://{AUTH0_TENANT}/oauth/token" \
  --header 'content-type: application/json' \
  --data '{
    "client_id": "'"$AUTH0_CLIENT_ID"'",
    "client_secret": "'"$AUTH0_CLIENT_SECRET"'",
    "audience": "https://{SHORT_DOMAIN}/-/api",
    "grant_type": "client_credentials"
  }' | jq -r .access_token)
```

> The audience is per-environment and distinct (D-8); a token minted for one
> environment is rejected by every other.

---

## 2. Create a link

```bash
curl -s -X POST "{API_BASE}/-/api/v1/links" \
  -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{
    "destination_url": "https://app.example.com/notifications/view?source=sms&ref=42",
    "org_id": "org_1234",
    "description": "Q3 maintenance notice (no PII in this field)"
  }'
# 201 -> { slug, short_url, destination_url, org_id, created_at, ... }
# 200 -> same, reused: an active link already existed for this (org_id, destination_url)
```

Notes:

- `destination_url` **must** be on the environment's allowlist (§6.1) or you get
  `422 { "error": "destination_not_allowed", "reason": "<code>" }`. The allowlist
  lives in SSM (`/shortlink/{ENV}/allowlist`) and changes via Terraform, not the API.
- Creation is idempotent per `(org_id, destination_url)` — safe to call once per
  org per notification; the sender interpolates the returned `short_url`.
- `description` must never contain customer PII (documented; §5.1).
- Optional `expires_at` (ISO8601, must be future, ≤ 5 years); optional
  `reuse_existing: false` to force a new slug.

## 3. Get / list links

```bash
curl -s "{API_BASE}/-/api/v1/links/{slug}" -H "Authorization: Bearer $TOKEN"      # get
curl -s "{API_BASE}/-/api/v1/links?org_id=org_1234&limit=50" \
  -H "Authorization: Bearer $TOKEN"                                               # list (org-scoped)
# paginate with the returned next_cursor: ...&cursor=<next_cursor>
```

`org_id` is required on list — there is no unscoped "list everything" (§6.6).

## 4. Disable a link

Disabling is preferred over deletion (audit trail; no hard delete in v1).

```bash
curl -s -X POST "{API_BASE}/-/api/v1/links/{slug}/disable" \
  -H "Authorization: Bearer $TOKEN"
# 200 -> status: "disabled". Subsequent clicks get the uniform 404.
```

A disabled link leaves the reuse index, so a later create for the same
destination mints a fresh slug (it will not "resurrect" the disabled one).

## 5. Health check

```bash
curl -s "{API_BASE}/-/health"   # 200 {"status":"ok"} — touches no dependencies
```

---

## 6. Respond to the enumeration alarm (`{ENV}-404-enumeration`)

Fires (ticket) when `not_found` clicks exceed the threshold over 5 minutes
(`enumeration_alarm_threshold`, default 200). Slugs are non-enumerable 8-char
CSPRNG (~62^8), so this is scraping/scanning, not a breach.

1. Open the CloudWatch dashboard `{ENV}` → "Click outcomes" and the redirect log
   group `/aws/lambda/shortlink-{ENV}-redirect`. Confirm the rate and whether it
   is one coarse source (logs carry only a truncated IP /24·/48).
2. Malformed slugs are already rejected pre-DB and cost almost nothing; a valid-
   format miss burst is the thing to watch.
3. Mitigations, in order:
   - Lower the API Gateway throttle (`redirect_throttle_rate`/`_burst`) via
     Terraform if the source is saturating capacity.
   - **Per-IP** blocking requires the CloudFront + WAF phase (Q-7 / B-11) — AWS
     WAF cannot attach to an HTTP API. If enumeration is sustained/abusive,
     prioritize that phase and add a WAF rate rule + IP block at the edge.
   - There is nothing sensitive to leak via the redirect path (slugs carry no
     tenant info; the 404 is uniform), so this is availability/cost, not disclosure.
4. Close the ticket once the rate returns to baseline; note the source range.

## 7. Respond to the admin auth-failure alarm (`{ENV}-admin-auth-failures`)

Fires (ticket) on an auth-failure spike. Logs record only `event: auth_failed`
with a coarse `reason` (never the token).

1. Check whether a legitimate caller has an expired/rotated credential (common
   after a rotation) vs. an unexpected source.
2. If a caller is broken, re-issue/rotate its M2M client (§8) and update the
   caller's secret.
3. If unexpected, the admin route is throttled (20 rps) and JWT-gated; escalate
   for the CloudFront/WAF IP-allowlist phase if abuse persists.

## 8. Rotate an Auth0 M2M client

The service validates tokens by issuer + audience + signature (JWKS) + scope —
it holds **no** client secret, so rotating a caller's credential needs **no
service change** in the common case.

- **Rotate a client secret** (same tenant/audience): rotate in Auth0, update the
  calling system's secret. No deploy needed — the service never sees the secret.
- **Replace the M2M application** (new client): grant it `links:read`/`links:write`
  in Auth0, point the caller at the new client. `created_by` on new links will
  show the new client ID. No deploy needed.
- **Change the tenant, issuer, audience, or JWKS URL**: update the SSM params
  `/shortlink/{ENV}/auth0/{issuer,audience,jwks_uri}` (via the env `tfvars` +
  `terraform apply`), which redeploys the admin Lambda env. Because the audience
  is per-environment, never point two environments at the same audience.

---

## 9. Configuration reference (SSM, per environment)

Path prefix `/shortlink/{ENV}/` (SecureString; non-secret config, no API keys):

| Parameter        | Purpose                                           |
| :--------------- | :------------------------------------------------ |
| `allowlist`      | Comma-separated destination host allowlist (§6.1) |
| `short_domain`   | Short domain used to build `short_url`            |
| `auth0/issuer`   | Auth0 issuer URL (per-env tenant)                 |
| `auth0/audience` | Auth0 API audience (distinct per env)             |
| `auth0/jwks_uri` | Auth0 JWKS URL                                    |

Changes are Terraform applies (git audit trail); values are injected into the
admin Lambda environment at deploy (B-10) — the Lambda never reads SSM at runtime.

## 10. Deploy & rollback

- **Deploy:** run the `Deploy` GitHub Action for the target environment
  (`plan`, review, then `apply`). Prod is gated behind Environment approval.
  The IAM Access Analyzer + `simulate-custom-policy` gate must pass first.
- **Rollback (service):** the sending system falling back to full URLs (or
  halting link inclusion) is the instant rollback path — the redirect service is
  additive and has no callers to break (§11).
- **Rollback (infra):** `terraform apply` of the previous tagged configuration.
  DynamoDB data is not migrated in v1, so rollbacks are schema-safe.
