data "aws_caller_identity" "current" {}

locals {
  name_prefix = "shortlink-${var.environment}"

  table_name       = "${local.name_prefix}-links"
  org_index_name   = "org_id-index"
  reuse_index_name = "active-reuse-index"
  event_bus_name   = "${local.name_prefix}-events"
  account_id       = data.aws_caller_identity.current.account_id
  ssm_prefix       = "/shortlink/${var.environment}"

  # Standard tag set (SPEC.md §6.3). Applied per-resource here and expected to
  # also be set via a provider default_tags block in the environment root.
  standard_tags = merge(
    {
      service               = "shortlink"
      environment           = var.environment
      "data-classification" = "operational"
      "managed-by"          = "terraform"
    },
    var.tags,
  )
}
