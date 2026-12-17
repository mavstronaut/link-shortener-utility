# Log groups, alarms, and a dashboard (SPEC.md §6.4 retention, §10 observability).
# Log groups are pre-created (not auto-created by Lambda) so retention is set and
# the function roles can be granted only stream/put on their own group.

locals {
  metric_namespace = "shortlink/${var.environment}"
  api_dimensions = {
    ApiId = aws_apigatewayv2_api.this.id
    Stage = "$default"
  }
}

# --- Log groups --------------------------------------------------------------
# checkov CKV_AWS_158 (KMS CMK on log groups) is intentionally skipped: these
# carry operational data only (no full IPs, no PII, no secrets — SPEC.md §6.4)
# and use default CloudWatch encryption; a CMK is deferred to avoid standing cost.

resource "aws_cloudwatch_log_group" "redirect" {
  #checkov:skip=CKV_AWS_158:Operational logs, no PII/secrets; default encryption, CMK deferred.
  #checkov:skip=CKV_AWS_338:SPEC.md §6.4 mandates 90-day retention (data minimization) — intentionally shorter than the 1-year default.
  name              = "/aws/lambda/${local.name_prefix}-redirect"
  retention_in_days = var.log_retention_days
  tags              = local.standard_tags
}

resource "aws_cloudwatch_log_group" "admin" {
  #checkov:skip=CKV_AWS_158:Operational logs, no PII/secrets; default encryption, CMK deferred.
  #checkov:skip=CKV_AWS_338:SPEC.md §6.4 mandates 90-day retention (data minimization) — intentionally shorter than the 1-year default.
  name              = "/aws/lambda/${local.name_prefix}-admin"
  retention_in_days = var.log_retention_days
  tags              = local.standard_tags
}

resource "aws_cloudwatch_log_group" "health" {
  #checkov:skip=CKV_AWS_158:Operational logs, no PII/secrets; default encryption, CMK deferred.
  #checkov:skip=CKV_AWS_338:SPEC.md §6.4 mandates 90-day retention (data minimization) — intentionally shorter than the 1-year default.
  name              = "/aws/lambda/${local.name_prefix}-health"
  retention_in_days = var.log_retention_days
  tags              = local.standard_tags
}

resource "aws_cloudwatch_log_group" "access" {
  #checkov:skip=CKV_AWS_158:Access logs exclude client IP; operational only; default encryption.
  #checkov:skip=CKV_AWS_338:SPEC.md §6.4 mandates 90-day retention (data minimization) — intentionally shorter than the 1-year default.
  name              = "/aws/apigateway/${local.name_prefix}"
  retention_in_days = var.log_retention_days
  tags              = local.standard_tags
}

resource "aws_cloudwatch_log_group" "events" {
  #checkov:skip=CKV_AWS_158:Click events carry no PII/full IP (SPEC.md §7); default encryption.
  #checkov:skip=CKV_AWS_338:SPEC.md §6.4 mandates 90-day retention (data minimization) — intentionally shorter than the 1-year default.
  name              = "/aws/events/${local.name_prefix}-clicks"
  retention_in_days = var.log_retention_days
  tags              = local.standard_tags
}

# --- Alarm topic -------------------------------------------------------------
# Subscriptions (email/PagerDuty/etc.) are attached out of band per environment.

resource "aws_sns_topic" "alarms" {
  #checkov:skip=CKV_AWS_26:Alarm notifications carry no sensitive data; KMS deferred to avoid standing cost.
  name = "${local.name_prefix}-alarms"
  tags = local.standard_tags
}

# --- Metric filters (custom metrics from structured logs) --------------------

resource "aws_cloudwatch_log_metric_filter" "not_found" {
  name           = "${local.name_prefix}-not-found-clicks"
  log_group_name = aws_cloudwatch_log_group.redirect.name
  pattern        = "{ $.event = \"click\" && $.outcome = \"not_found\" }"

  metric_transformation {
    name          = "NotFoundClicks"
    namespace     = local.metric_namespace
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_log_metric_filter" "auth_failed" {
  name           = "${local.name_prefix}-admin-auth-failures"
  log_group_name = aws_cloudwatch_log_group.admin.name
  pattern        = "{ $.event = \"auth_failed\" }"

  metric_transformation {
    name          = "AdminAuthFailures"
    namespace     = local.metric_namespace
    value         = "1"
    default_value = "0"
  }
}

# --- Alarms (page) -----------------------------------------------------------

resource "aws_cloudwatch_metric_alarm" "http_5xx_rate" {
  alarm_name          = "${local.name_prefix}-5xx-rate"
  alarm_description   = "Redirect/admin 5xx rate > 1% over 5 minutes (SPEC.md §10, page)."
  comparison_operator = "GreaterThanThreshold"
  evaluation_periods  = 1
  threshold           = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]

  metric_query {
    id          = "e1"
    expression  = "100*(m5xx/mcount)"
    label       = "5xx percentage"
    return_data = true
  }
  metric_query {
    id = "m5xx"
    metric {
      namespace   = "AWS/ApiGateway"
      metric_name = "5xx"
      dimensions  = local.api_dimensions
      period      = 300
      stat        = "Sum"
    }
  }
  metric_query {
    id = "mcount"
    metric {
      namespace   = "AWS/ApiGateway"
      metric_name = "Count"
      dimensions  = local.api_dimensions
      period      = 300
      stat        = "Sum"
    }
  }

  tags = local.standard_tags
}

resource "aws_cloudwatch_metric_alarm" "p95_latency" {
  alarm_name          = "${local.name_prefix}-p95-latency"
  alarm_description   = "Redirect/admin p95 latency high over 10 minutes (SPEC.md §10, page)."
  namespace           = "AWS/ApiGateway"
  metric_name         = "Latency"
  dimensions          = local.api_dimensions
  extended_statistic  = "p95"
  period              = 300
  evaluation_periods  = 2
  comparison_operator = "GreaterThanThreshold"
  threshold           = var.p95_latency_alarm_ms
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  ok_actions          = [aws_sns_topic.alarms.arn]
  tags                = local.standard_tags
}

resource "aws_cloudwatch_metric_alarm" "dynamo_throttles" {
  alarm_name          = "${local.name_prefix}-dynamo-throttles"
  alarm_description   = "Any DynamoDB throttling (should be zero on on-demand) (SPEC.md §10, page)."
  namespace           = "AWS/DynamoDB"
  metric_name         = "ThrottledRequests"
  dimensions          = { TableName = aws_dynamodb_table.links.name }
  period              = 300
  evaluation_periods  = 1
  statistic           = "Sum"
  comparison_operator = "GreaterThanThreshold"
  threshold           = 0
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  tags                = local.standard_tags
}

# --- Alarms (ticket) ---------------------------------------------------------

resource "aws_cloudwatch_metric_alarm" "enumeration" {
  alarm_name          = "${local.name_prefix}-404-enumeration"
  alarm_description   = "Sustained not_found rate suggests slug enumeration (SPEC.md §10, ticket)."
  namespace           = local.metric_namespace
  metric_name         = "NotFoundClicks"
  period              = 300
  evaluation_periods  = 1
  statistic           = "Sum"
  comparison_operator = "GreaterThanThreshold"
  threshold           = var.enumeration_alarm_threshold
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  tags                = local.standard_tags
}

resource "aws_cloudwatch_metric_alarm" "admin_auth_failures" {
  alarm_name          = "${local.name_prefix}-admin-auth-failures"
  alarm_description   = "Spike in admin auth failures (SPEC.md §10, ticket)."
  namespace           = local.metric_namespace
  metric_name         = "AdminAuthFailures"
  period              = 300
  evaluation_periods  = 1
  statistic           = "Sum"
  comparison_operator = "GreaterThanThreshold"
  threshold           = 10
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alarms.arn]
  tags                = local.standard_tags
}

# --- Dashboard ---------------------------------------------------------------

resource "aws_cloudwatch_dashboard" "this" {
  dashboard_name = local.name_prefix
  dashboard_body = jsonencode({
    widgets = [
      {
        type = "metric", x = 0, y = 0, width = 12, height = 6,
        properties = {
          title  = "Requests / 4xx / 5xx",
          region = var.aws_region,
          view   = "timeSeries",
          metrics = [
            ["AWS/ApiGateway", "Count", "ApiId", aws_apigatewayv2_api.this.id, "Stage", "$default"],
            ["AWS/ApiGateway", "4xx", "ApiId", aws_apigatewayv2_api.this.id, "Stage", "$default"],
            ["AWS/ApiGateway", "5xx", "ApiId", aws_apigatewayv2_api.this.id, "Stage", "$default"]
          ]
        }
      },
      {
        type = "metric", x = 12, y = 0, width = 12, height = 6,
        properties = {
          title  = "Latency p50/p95",
          region = var.aws_region,
          view   = "timeSeries",
          metrics = [
            ["AWS/ApiGateway", "Latency", "ApiId", aws_apigatewayv2_api.this.id, "Stage", "$default", { stat = "p50" }],
            ["AWS/ApiGateway", "Latency", "ApiId", aws_apigatewayv2_api.this.id, "Stage", "$default", { stat = "p95" }]
          ]
        }
      },
      {
        type = "metric", x = 0, y = 6, width = 12, height = 6,
        properties = {
          title  = "Click outcomes",
          region = var.aws_region,
          view   = "timeSeries",
          metrics = [
            [local.metric_namespace, "NotFoundClicks"],
            [local.metric_namespace, "AdminAuthFailures"]
          ]
        }
      }
    ]
  })
}
