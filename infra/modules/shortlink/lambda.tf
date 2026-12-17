# Lambda functions. A single build artifact contains all handler entrypoints;
# each function selects its handler. The redirect function is kept lean (small
# memory, short timeout) to minimize cold-start impact on the hot path
# (SPEC.md §8). Config reaches the admin function via environment variables
# sourced from the SSM parameters (DECISIONS.md B-10) — the functions never read
# SSM at runtime, so their roles need no ssm:* permissions.

data "archive_file" "lambda" {
  type        = "zip"
  source_dir  = var.lambda_build_dir
  output_path = "${path.module}/.build/${local.name_prefix}.zip"
}

resource "aws_lambda_function" "redirect" {
  #checkov:skip=CKV_AWS_116:Redirect is a synchronous API handler; a DLQ does not apply.
  #checkov:skip=CKV_AWS_117:Public serverless design; no VPC resources to reach.
  #checkov:skip=CKV_AWS_115:On-demand scaling is intended; no reserved concurrency cap.
  #checkov:skip=CKV_AWS_272:Code signing not in scope for v1.
  #checkov:skip=CKV_AWS_50:X-Ray tracing deferred; enabling it would widen the least-privilege role and add hot-path cold-start cost.
  #checkov:skip=CKV_AWS_173:Env vars are non-secret config; default Lambda encryption suffices.
  function_name = "${local.name_prefix}-redirect"
  role          = aws_iam_role.redirect.arn
  runtime       = var.lambda_runtime
  architectures = [var.lambda_architecture]
  handler       = "redirect.lambda.handler"

  filename         = data.archive_file.lambda.output_path
  source_code_hash = data.archive_file.lambda.output_base64sha256

  memory_size = 256
  timeout     = 5

  environment {
    variables = {
      TABLE_NAME     = aws_dynamodb_table.links.name
      EVENT_BUS_NAME = aws_cloudwatch_event_bus.this.name
      ENVIRONMENT    = var.environment
    }
  }

  depends_on = [aws_cloudwatch_log_group.redirect, aws_iam_role_policy.redirect]
  tags       = merge(local.standard_tags, { Name = "${local.name_prefix}-redirect" })
}

resource "aws_lambda_function" "admin" {
  #checkov:skip=CKV_AWS_116:Admin is a synchronous API handler; a DLQ does not apply.
  #checkov:skip=CKV_AWS_117:Public serverless design; no VPC resources to reach.
  #checkov:skip=CKV_AWS_115:On-demand scaling is intended; no reserved concurrency cap.
  #checkov:skip=CKV_AWS_272:Code signing not in scope for v1.
  #checkov:skip=CKV_AWS_50:X-Ray tracing deferred; enabling it would widen the least-privilege role and add hot-path cold-start cost.
  #checkov:skip=CKV_AWS_173:Env vars are non-secret config (issuer/audience/allowlist); default encryption suffices.
  function_name = "${local.name_prefix}-admin"
  role          = aws_iam_role.admin.arn
  runtime       = var.lambda_runtime
  architectures = [var.lambda_architecture]
  handler       = "admin.lambda.handler"

  filename         = data.archive_file.lambda.output_path
  source_code_hash = data.archive_file.lambda.output_base64sha256

  memory_size = 512
  timeout     = 10

  environment {
    variables = {
      TABLE_NAME              = aws_dynamodb_table.links.name
      ORG_INDEX_NAME          = local.org_index_name
      ACTIVE_REUSE_INDEX_NAME = local.reuse_index_name
      SHORT_DOMAIN            = aws_ssm_parameter.short_domain.value
      ALLOWLIST               = aws_ssm_parameter.allowlist.value
      AUTH0_ISSUER            = aws_ssm_parameter.auth0_issuer.value
      AUTH0_AUDIENCE          = aws_ssm_parameter.auth0_audience.value
      AUTH0_JWKS_URI          = aws_ssm_parameter.auth0_jwks_uri.value
      ENVIRONMENT             = var.environment
    }
  }

  depends_on = [aws_cloudwatch_log_group.admin, aws_iam_role_policy.admin]
  tags       = merge(local.standard_tags, { Name = "${local.name_prefix}-admin" })
}

resource "aws_lambda_function" "health" {
  #checkov:skip=CKV_AWS_116:Health is a synchronous API handler; a DLQ does not apply.
  #checkov:skip=CKV_AWS_117:Public serverless design; no VPC resources to reach.
  #checkov:skip=CKV_AWS_115:On-demand scaling is intended; no reserved concurrency cap.
  #checkov:skip=CKV_AWS_272:Code signing not in scope for v1.
  #checkov:skip=CKV_AWS_50:X-Ray tracing deferred; enabling it would widen the least-privilege role and add hot-path cold-start cost.
  function_name = "${local.name_prefix}-health"
  role          = aws_iam_role.health.arn
  runtime       = var.lambda_runtime
  architectures = [var.lambda_architecture]
  handler       = "health.lambda.handler"

  filename         = data.archive_file.lambda.output_path
  source_code_hash = data.archive_file.lambda.output_base64sha256

  memory_size = 128
  timeout     = 3

  depends_on = [aws_cloudwatch_log_group.health, aws_iam_role_policy.health]
  tags       = merge(local.standard_tags, { Name = "${local.name_prefix}-health" })
}
