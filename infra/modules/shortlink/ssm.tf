# Configuration in SSM Parameter Store (SPEC.md §6.1, §6.2). These are the
# source of truth for per-environment config and are injected into the admin
# Lambda's environment at deploy time (see lambda.tf / DECISIONS.md B-10).
# All values here are configuration, not secrets (there are no static API keys
# in v1 — JWT only). Changes are Terraform applies with a git/audit trail.

resource "aws_ssm_parameter" "allowlist" {
  #checkov:skip=CKV_AWS_337:Non-secret config; SecureString with the AWS-managed aws/ssm key suffices; CMK deferred to avoid standing cost.
  name  = "${local.ssm_prefix}/allowlist"
  type  = "SecureString"
  value = join(",", var.allowlist)
  tags  = local.standard_tags
}

resource "aws_ssm_parameter" "short_domain" {
  #checkov:skip=CKV_AWS_337:Non-secret config; SecureString with the AWS-managed aws/ssm key suffices; CMK deferred to avoid standing cost.
  name  = "${local.ssm_prefix}/short_domain"
  type  = "SecureString"
  value = var.short_domain
  tags  = local.standard_tags
}

resource "aws_ssm_parameter" "auth0_issuer" {
  #checkov:skip=CKV_AWS_337:Non-secret config; SecureString with the AWS-managed aws/ssm key suffices; CMK deferred to avoid standing cost.
  name  = "${local.ssm_prefix}/auth0/issuer"
  type  = "SecureString"
  value = var.auth0_issuer
  tags  = local.standard_tags
}

resource "aws_ssm_parameter" "auth0_audience" {
  #checkov:skip=CKV_AWS_337:Non-secret config; SecureString with the AWS-managed aws/ssm key suffices; CMK deferred to avoid standing cost.
  name  = "${local.ssm_prefix}/auth0/audience"
  type  = "SecureString"
  value = var.auth0_audience
  tags  = local.standard_tags
}

resource "aws_ssm_parameter" "auth0_jwks_uri" {
  #checkov:skip=CKV_AWS_337:Non-secret config; SecureString with the AWS-managed aws/ssm key suffices; CMK deferred to avoid standing cost.
  name  = "${local.ssm_prefix}/auth0/jwks_uri"
  type  = "SecureString"
  value = var.auth0_jwks_uri
  tags  = local.standard_tags
}
