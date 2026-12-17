# Infrastructure (Terraform / OpenTofu)

IaC for the short-link redirect service (SPEC.md §3, §6.3). Kept on the shared
Terraform / OpenTofu feature baseline; AWS provider pinned `~> 5.0`.

```
infra/
  modules/shortlink/      # one reusable service module
    dynamodb.tf           # short_links table + org_id-index + sparse active-reuse-index (B-5)
    lambda.tf             # redirect / admin / health functions (artifact from ../../dist)
    apigw.tf              # HTTP API, routes, stage throttling, IP-free access logs, optional custom domain
    events.tf             # EventBridge bus + link.clicked -> CloudWatch Logs analytics sink
    ssm.tf                # per-env config (SecureString) — source of truth for the admin Lambda env (B-10)
    iam.tf                # per-function roles; policies rendered from iam-policies/*.json.tftpl
    iam-policies/         # the exact policy docs, validated by Access Analyzer (scripts/validate-iam-policies.sh)
    observability.tf      # log groups (90d), SNS, metric filters, alarms, dashboard (§10)
    variables.tf outputs.tf locals.tf versions.tf
  environments/
    uat/ demo/            # non-prod AWS account (separate state keys, resources)
    prod/                 # prod AWS account
  bootstrap/              # per-account remote-state backend (S3 + DynamoDB lock) — run once
```

## Environments (D-11)

`uat` + `demo` deploy to the **non-prod** account, `prod` to the **prod** account —
fully separate state, tables, domains, Auth0 tenants, and allowlists. Each env
root uses a partial S3 backend configured at init via `backend.hcl` (bucket +
lock table created by `bootstrap` per account).

## Configuration

All per-environment values are inputs (never hardcoded). `terraform.tfvars` in
each env root carries **non-secret** config with `REPLACE-…` placeholders for the
short domain (pending Q-1) and Auth0 tenant. There are no secrets in the repo
(JWT-only; no static API keys — SPEC.md §6.2). Config is stored in SSM
(`/shortlink/{env}/*`, SecureString) and injected into the admin Lambda env at
deploy (B-10), so the Lambda roles need no `ssm:*` permission.

## Validation (mirrors CI)

```bash
terraform fmt -check -recursive infra
# per config: init -backend=false + validate
terraform -chdir=infra/modules/shortlink init -backend=false && terraform -chdir=infra/modules/shortlink validate
tflint --chdir infra --recursive
checkov -d infra --framework terraform

# IAM Access Analyzer gate (SPEC.md §6.3) — needs read-only AWS creds:
AWS_PROFILE=<profile> scripts/validate-iam-policies.sh us-east-2
```

## Deploy

`terraform apply` is **not** run in the proof-of-concept (no resources created).
Deployment is driven by `.github/workflows/deploy.yml` (OIDC role assumption; the
Access Analyzer ValidatePolicy gate runs in this credentialed stage, never in the
credential-free CI). A custom domain (`create_custom_domain`) and its ACM cert
are attached only once the short domain exists (Q-1).

## Notes

- **WAF (B-11):** AWS WAFv2 cannot attach to API Gateway _HTTP_ APIs, so v1 abuse
  control is API Gateway stage/route **throttling** plus mandatory admin JWT and
  the §10 enumeration/auth-failure alarms. WAF IP-allowlist/rate rules move to the
  CloudFront phase (Q-7).
- **IAM:** one role per function, action/resource-scoped to per-env resource
  ARNs with an `aws:RequestedRegion` pin and an explicit insecure-transport deny;
  no wildcards; trust policies pin `lambda.amazonaws.com` with `aws:SourceAccount`.
  DynamoDB data-plane actions do not support `aws:ResourceTag`, so isolation
  relies on per-env ARNs + per-account separation + region (B-12). Policies pass
  Access Analyzer `ValidatePolicy` **and** `simulate-custom-policy` (the gate
  proves each role authorizes exactly its operations — catching fail-closed/
  over-grant that static analysis misses).
