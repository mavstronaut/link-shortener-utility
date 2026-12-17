terraform {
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

  backend "s3" {}
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = {
      service               = "shortlink"
      environment           = "prod"
      "data-classification" = "operational"
      "managed-by"          = "terraform"
    }
  }
}

module "shortlink" {
  source = "../../modules/shortlink"

  environment      = "prod"
  aws_region       = var.aws_region
  lambda_build_dir = var.lambda_build_dir

  allowlist    = var.allowlist
  short_domain = var.short_domain

  auth0_issuer   = var.auth0_issuer
  auth0_audience = var.auth0_audience
  auth0_jwks_uri = var.auth0_jwks_uri

  create_custom_domain = var.create_custom_domain
  acm_certificate_arn  = var.acm_certificate_arn

  # prod: protect the table from accidental destroy.
  deletion_protection = true
}
