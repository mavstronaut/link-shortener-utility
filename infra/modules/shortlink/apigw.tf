# API Gateway HTTP API (SPEC.md §3, §4). Routes:
#   ANY /{slug}              -> redirect Lambda (handler enforces GET/HEAD/405)
#   GET /-/health            -> health Lambda
#   ANY /-/api/{proxy+}      -> admin Lambda (does its own routing/authz)
#
# Abuse/availability control is stage + per-route throttling (SPEC.md §6.5, §8).
# NOTE (DECISIONS.md B-11): AWS WAFv2 cannot associate with API Gateway *HTTP*
# APIs, so IP-allowlist / rate WAF rules are deferred to the CloudFront phase
# (Q-7). Throttling is the v1 in-line control; JWT remains mandatory on admin.

resource "aws_apigatewayv2_api" "this" {
  name          = local.name_prefix
  protocol_type = "HTTP"
  # The redirect endpoint drops any query string; disable_execute_api_endpoint
  # stays false so the API is reachable before a custom domain exists (Q-1).
  tags = merge(local.standard_tags, { Name = local.name_prefix })
}

resource "aws_apigatewayv2_integration" "redirect" {
  api_id                 = aws_apigatewayv2_api.this.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.redirect.invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_integration" "admin" {
  api_id                 = aws_apigatewayv2_api.this.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.admin.invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_integration" "health" {
  api_id                 = aws_apigatewayv2_api.this.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.health.invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "redirect" {
  #checkov:skip=CKV_AWS_309:redirect/health are intentionally public (SPEC.md 4.1/4.3); admin authenticates via in-Lambda Auth0 JWT + scope checks (D-8).
  api_id    = aws_apigatewayv2_api.this.id
  route_key = "ANY /{slug}"
  target    = "integrations/${aws_apigatewayv2_integration.redirect.id}"
}

resource "aws_apigatewayv2_route" "health" {
  #checkov:skip=CKV_AWS_309:redirect/health are intentionally public (SPEC.md 4.1/4.3); admin authenticates via in-Lambda Auth0 JWT + scope checks (D-8).
  api_id    = aws_apigatewayv2_api.this.id
  route_key = "GET /-/health"
  target    = "integrations/${aws_apigatewayv2_integration.health.id}"
}

resource "aws_apigatewayv2_route" "admin" {
  #checkov:skip=CKV_AWS_309:redirect/health are intentionally public (SPEC.md 4.1/4.3); admin authenticates via in-Lambda Auth0 JWT + scope checks (D-8).
  api_id    = aws_apigatewayv2_api.this.id
  route_key = "ANY /-/api/{proxy+}"
  target    = "integrations/${aws_apigatewayv2_integration.admin.id}"
}

resource "aws_apigatewayv2_stage" "default" {
  api_id      = aws_apigatewayv2_api.this.id
  name        = "$default"
  auto_deploy = true

  default_route_settings {
    throttling_rate_limit    = var.redirect_throttle_rate
    throttling_burst_limit   = var.redirect_throttle_burst
    detailed_metrics_enabled = true
  }

  # Stricter throttle on the admin routes.
  route_settings {
    route_key                = aws_apigatewayv2_route.admin.route_key
    throttling_rate_limit    = var.admin_throttle_rate
    throttling_burst_limit   = var.admin_throttle_burst
    detailed_metrics_enabled = true
  }

  # Access logs deliberately exclude the client IP: full IPs must never be
  # logged (SPEC.md §6.4). No Authorization header, body, or query is logged.
  access_log_settings {
    destination_arn = aws_cloudwatch_log_group.access.arn
    format = jsonencode({
      requestId        = "$context.requestId"
      requestTime      = "$context.requestTime"
      httpMethod       = "$context.httpMethod"
      routeKey         = "$context.routeKey"
      status           = "$context.status"
      protocol         = "$context.protocol"
      responseLength   = "$context.responseLength"
      integrationError = "$context.integrationErrorMessage"
    })
  }

  tags = merge(local.standard_tags, { Name = local.name_prefix })
}

# Allow API Gateway to invoke each function (scoped to this API).
resource "aws_lambda_permission" "redirect" {
  statement_id  = "AllowApiGwInvokeRedirect"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.redirect.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.this.execution_arn}/*/*"
}

resource "aws_lambda_permission" "admin" {
  statement_id  = "AllowApiGwInvokeAdmin"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.admin.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.this.execution_arn}/*/*"
}

resource "aws_lambda_permission" "health" {
  statement_id  = "AllowApiGwInvokeHealth"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.health.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.this.execution_arn}/*/*"
}

# --- Optional custom domain (DECISIONS.md Q-1) -------------------------------

resource "aws_apigatewayv2_domain_name" "this" {
  count       = var.create_custom_domain ? 1 : 0
  domain_name = var.short_domain

  domain_name_configuration {
    certificate_arn = var.acm_certificate_arn
    endpoint_type   = "REGIONAL"
    security_policy = "TLS_1_2"
  }

  tags = merge(local.standard_tags, { Name = var.short_domain })
}

resource "aws_apigatewayv2_api_mapping" "this" {
  count       = var.create_custom_domain ? 1 : 0
  api_id      = aws_apigatewayv2_api.this.id
  domain_name = aws_apigatewayv2_domain_name.this[0].id
  stage       = aws_apigatewayv2_stage.default.id
}
