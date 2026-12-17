# EventBridge click-event pipeline (SPEC.md §7, D-12). The redirect Lambda emits
# link.clicked events to this bus; a rule fans them to a CloudWatch Logs group
# as the v1 analytics sink (downstream consumers can subscribe later).

resource "aws_cloudwatch_event_bus" "this" {
  name = local.event_bus_name
  tags = merge(local.standard_tags, { Name = local.event_bus_name })
}

resource "aws_cloudwatch_event_rule" "click" {
  name           = "${local.name_prefix}-link-clicked"
  event_bus_name = aws_cloudwatch_event_bus.this.name
  description    = "Route shortlink link.clicked events to the analytics log group."

  event_pattern = jsonencode({
    source        = ["shortlink"]
    "detail-type" = ["link.clicked"]
  })

  tags = local.standard_tags
}

resource "aws_cloudwatch_event_target" "click_to_logs" {
  rule           = aws_cloudwatch_event_rule.click.name
  event_bus_name = aws_cloudwatch_event_bus.this.name
  arn            = aws_cloudwatch_log_group.events.arn
}

# Allow EventBridge to deliver matched events into the analytics log group,
# scoped to this account, this log group, and this specific rule.
data "aws_iam_policy_document" "events_to_logs" {
  statement {
    sid    = "EventBridgeToCloudWatchLogs"
    effect = "Allow"
    principals {
      type        = "Service"
      identifiers = ["events.amazonaws.com", "delivery.logs.amazonaws.com"]
    }
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.events.arn}:*"]

    condition {
      test     = "ArnEquals"
      variable = "aws:SourceArn"
      values   = [aws_cloudwatch_event_rule.click.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account_id]
    }
  }
}

resource "aws_cloudwatch_log_resource_policy" "events_to_logs" {
  policy_name     = "${local.name_prefix}-events-to-logs"
  policy_document = data.aws_iam_policy_document.events_to_logs.json
}
