variable "aws_region" {
  description = "Region for the state bucket and lock table."
  type        = string
  default     = "us-east-2"
}

variable "state_bucket_name" {
  description = "Globally-unique S3 bucket name for Terraform state in this account."
  type        = string
}

variable "lock_table_name" {
  description = "DynamoDB table name for state locking in this account."
  type        = string
}
