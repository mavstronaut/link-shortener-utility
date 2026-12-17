# short_links table (SPEC.md §5.1, DECISIONS.md B-5).
#
# On-demand (absorbs click bursts, tiny working set). Two GSIs:
#  - org_id-index      : per-org listing (PK org_id, SK created_at)
#  - active-reuse-index: sparse exact-match reuse lookup (PK active_reuse_key,
#                        present only while a link is active)
# TTL on expires_at_epoch is lazy cleanup only; expiry is enforced at read time.

resource "aws_dynamodb_table" "links" {
  #checkov:skip=CKV_AWS_119:Operational non-PII data; default DynamoDB encryption (AWS-managed key) suffices; CMK deferred to avoid standing cost.
  name         = local.table_name
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "slug"

  attribute {
    name = "slug"
    type = "S"
  }
  attribute {
    name = "org_id"
    type = "S"
  }
  attribute {
    name = "created_at"
    type = "S"
  }
  attribute {
    name = "active_reuse_key"
    type = "S"
  }

  global_secondary_index {
    name            = local.org_index_name
    hash_key        = "org_id"
    range_key       = "created_at"
    projection_type = "ALL"
  }

  # Sparse: only active links carry active_reuse_key, so this index holds exactly
  # the reuse candidates.
  global_secondary_index {
    name            = local.reuse_index_name
    hash_key        = "active_reuse_key"
    projection_type = "ALL"
  }

  ttl {
    attribute_name = "expires_at_epoch"
    enabled        = true
  }

  point_in_time_recovery {
    enabled = true
  }

  server_side_encryption {
    enabled = true
  }

  deletion_protection_enabled = var.deletion_protection

  tags = merge(local.standard_tags, { Name = local.table_name })
}
