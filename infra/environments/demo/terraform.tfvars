# DEMO (non-prod AWS account — separate state/resources from uat). No secrets.

aws_region       = "us-east-2"
lambda_build_dir = "../../../dist"

allowlist = ["REPLACE-demo-destination-host"]

short_domain = "REPLACE-demo-short-domain"

auth0_issuer   = "https://REPLACE-demo-tenant.us.auth0.com/"
auth0_audience = "https://REPLACE-demo-short-domain/-/api"
auth0_jwks_uri = "https://REPLACE-demo-tenant.us.auth0.com/.well-known/jwks.json"

create_custom_domain = false
acm_certificate_arn  = ""
