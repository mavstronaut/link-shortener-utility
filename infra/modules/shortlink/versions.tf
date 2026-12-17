terraform {
  # Kept on the shared Terraform / OpenTofu feature baseline (SPEC.md §3, D-7)
  # so either binary can run these configurations.
  required_version = ">= 1.6"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.4"
    }
  }
}
