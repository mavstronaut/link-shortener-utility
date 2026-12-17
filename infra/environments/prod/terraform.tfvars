# PROD (prod AWS account — fully separate from non-prod). No secrets.

aws_region       = "us-east-2"
lambda_build_dir = "../../../dist"

allowlist = ["REPLACE-prod-destination-host"]

short_domain = "REPLACE-prod-short-domain"

auth0_issuer   = "https://REPLACE-prod-tenant.us.auth0.com/"
auth0_audience = "https://REPLACE-prod-short-domain/-/api"
auth0_jwks_uri = "https://REPLACE-prod-tenant.us.auth0.com/.well-known/jwks.json"

create_custom_domain = false
acm_certificate_arn  = ""
