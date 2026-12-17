variable "aws_region" {
  type    = string
  default = "us-east-2"
}

variable "lambda_build_dir" {
  description = "Path to the bundled Lambda artifact directory (from the app build)."
  type        = string
}

variable "allowlist" {
  type = list(string)
}

variable "short_domain" {
  type = string
}

variable "auth0_issuer" {
  type = string
}

variable "auth0_audience" {
  type = string
}

variable "auth0_jwks_uri" {
  type = string
}

variable "create_custom_domain" {
  type    = bool
  default = false
}

variable "acm_certificate_arn" {
  type    = string
  default = ""
}
