# UAT (non-prod AWS account). No secrets here — issuer/audience/JWKS are public
# config. Values marked REPLACE are filled in during deployment (see runbook);
# the short domain itself is pending DECISIONS.md Q-1.

aws_region       = "us-east-2"
lambda_build_dir = "../../../dist"

# Destination allowlist — uat points only at its own destination host (D-11).
allowlist = ["REPLACE-uat-destination-host"]

# The redirect service's own short domain (Q-1, placeholder until chosen).
short_domain = "REPLACE-uat-short-domain"

# Auth0 (uat tenant) — no default tenant; distinct audience per environment.
auth0_issuer   = "https://REPLACE-uat-tenant.us.auth0.com/"
auth0_audience = "https://REPLACE-uat-short-domain/-/api"
auth0_jwks_uri = "https://REPLACE-uat-tenant.us.auth0.com/.well-known/jwks.json"

# Custom domain attached only once the short domain + ACM cert exist (Q-1).
create_custom_domain = false
acm_certificate_arn  = ""
