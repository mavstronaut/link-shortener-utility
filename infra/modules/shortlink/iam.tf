# One role per Lambda; no shared execution roles (SPEC.md §6.3). Policies are
# rendered from the templates in iam-policies/ and validated in the deploy
# pipeline by IAM Access Analyzer ValidatePolicy AND simulate-custom-policy
# (the latter proves the roles authorize exactly their operations at runtime).
# Trust policies pin the lambda.amazonaws.com principal with an aws:SourceAccount
# condition; access policies are action- and resource-scoped (per-env resource
# ARNs) with an aws:RequestedRegion pin and an explicit insecure-transport deny.
# NOTE (DECISIONS.md B-12): DynamoDB data-plane actions do not support
# aws:ResourceTag, so environment isolation relies on the per-env ARNs +
# per-account separation (D-11) + region pin, not tag conditions.

locals {
  org_index_arn   = "${aws_dynamodb_table.links.arn}/index/${local.org_index_name}"
  reuse_index_arn = "${aws_dynamodb_table.links.arn}/index/${local.reuse_index_name}"

  assume_role_policy = templatefile("${path.module}/iam-policies/assume_role.json.tftpl", {
    account_id = local.account_id
  })
}

# --- Redirect role -----------------------------------------------------------

resource "aws_iam_role" "redirect" {
  name               = "${local.name_prefix}-redirect"
  assume_role_policy = local.assume_role_policy
  tags               = merge(local.standard_tags, { Name = "${local.name_prefix}-redirect" })
}

resource "aws_iam_role_policy" "redirect" {
  name = "access"
  role = aws_iam_role.redirect.id
  policy = templatefile("${path.module}/iam-policies/redirect_policy.json.tftpl", {
    table_arn     = aws_dynamodb_table.links.arn
    event_bus_arn = aws_cloudwatch_event_bus.this.arn
    log_group_arn = aws_cloudwatch_log_group.redirect.arn
    region        = var.aws_region
  })
}

# --- Admin role --------------------------------------------------------------

resource "aws_iam_role" "admin" {
  name               = "${local.name_prefix}-admin"
  assume_role_policy = local.assume_role_policy
  tags               = merge(local.standard_tags, { Name = "${local.name_prefix}-admin" })
}

resource "aws_iam_role_policy" "admin" {
  name = "access"
  role = aws_iam_role.admin.id
  policy = templatefile("${path.module}/iam-policies/admin_policy.json.tftpl", {
    table_arn       = aws_dynamodb_table.links.arn
    org_index_arn   = local.org_index_arn
    reuse_index_arn = local.reuse_index_arn
    log_group_arn   = aws_cloudwatch_log_group.admin.arn
    region          = var.aws_region
  })
}

# --- Health role -------------------------------------------------------------

resource "aws_iam_role" "health" {
  name               = "${local.name_prefix}-health"
  assume_role_policy = local.assume_role_policy
  tags               = merge(local.standard_tags, { Name = "${local.name_prefix}-health" })
}

resource "aws_iam_role_policy" "health" {
  name = "access"
  role = aws_iam_role.health.id
  policy = templatefile("${path.module}/iam-policies/health_policy.json.tftpl", {
    log_group_arn = aws_cloudwatch_log_group.health.arn
    region        = var.aws_region
  })
}
