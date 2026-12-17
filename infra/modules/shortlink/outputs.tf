output "api_id" {
  description = "HTTP API ID."
  value       = aws_apigatewayv2_api.this.id
}

output "api_endpoint" {
  description = "Default execute-api endpoint (used until a custom domain is attached)."
  value       = aws_apigatewayv2_api.this.api_endpoint
}

output "table_name" {
  description = "DynamoDB table name."
  value       = aws_dynamodb_table.links.name
}

output "table_arn" {
  description = "DynamoDB table ARN."
  value       = aws_dynamodb_table.links.arn
}

output "event_bus_name" {
  description = "EventBridge bus name for link.clicked events."
  value       = aws_cloudwatch_event_bus.this.name
}

output "redirect_function_name" {
  value       = aws_lambda_function.redirect.function_name
  description = "Redirect Lambda function name."
}

output "admin_function_name" {
  value       = aws_lambda_function.admin.function_name
  description = "Admin Lambda function name."
}

output "alarm_topic_arn" {
  description = "SNS topic ARN for alarms (attach subscriptions out of band)."
  value       = aws_sns_topic.alarms.arn
}

output "iam_role_arns" {
  description = "Per-function IAM role ARNs (for auditing least privilege)."
  value = {
    redirect = aws_iam_role.redirect.arn
    admin    = aws_iam_role.admin.arn
    health   = aws_iam_role.health.arn
  }
}
