variable "environment" {
  description = "Deployment environment. Drives naming, tags, and IAM conditions."
  type        = string
  validation {
    condition     = contains(["uat", "demo", "prod"], var.environment)
    error_message = "environment must be one of: uat, demo, prod."
  }
}

variable "aws_region" {
  description = "Region the service is deployed to. IAM policies pin aws:RequestedRegion to this."
  type        = string
}

# --- Lambda artifact ---------------------------------------------------------

variable "lambda_build_dir" {
  description = "Directory containing the bundled Lambda handlers (redirect.lambda.js, admin.lambda.js, health.lambda.js) and their dependencies. Produced by the app build."
  type        = string
}

variable "lambda_runtime" {
  description = "Lambda runtime."
  type        = string
  default     = "nodejs20.x"
}

variable "lambda_architecture" {
  description = "Lambda CPU architecture."
  type        = string
  default     = "arm64"
}

# --- Destination allowlist + config (SPEC.md §6.1, §6.2) ---------------------

variable "allowlist" {
  description = "Per-environment destination host allowlist (exact hosts or single-label wildcards). Stored in SSM and injected into the admin Lambda."
  type        = list(string)
  validation {
    condition     = length(var.allowlist) > 0
    error_message = "allowlist must contain at least one host (fail closed)."
  }
}

variable "short_domain" {
  description = "Short domain used to build short_url values (e.g. uat.example.link). May be a placeholder until DECISIONS.md Q-1 is resolved."
  type        = string
}

# --- Auth0 (SPEC.md §6.2, D-8) — per environment, no defaults ----------------

variable "auth0_issuer" {
  description = "Auth0 issuer URL for this environment's tenant. No default — must be supplied per environment."
  type        = string
}

variable "auth0_audience" {
  description = "Auth0 API audience for this environment (distinct per environment so cross-env tokens fail)."
  type        = string
}

variable "auth0_jwks_uri" {
  description = "Auth0 JWKS URI for this environment's tenant."
  type        = string
}

# --- Custom domain (optional; DECISIONS.md Q-1) ------------------------------

variable "create_custom_domain" {
  description = "Whether to attach an API Gateway custom domain. Left false until the short domain + ACM cert exist (Q-1)."
  type        = bool
  default     = false
}

variable "acm_certificate_arn" {
  description = "ACM certificate ARN for the custom domain (required only when create_custom_domain = true)."
  type        = string
  default     = ""
}

# --- Throttling (SPEC.md §6.5, §8) -------------------------------------------

variable "redirect_throttle_rate" {
  description = "Steady-state requests/sec for the public redirect routes (sized above the §8 burst profile)."
  type        = number
  default     = 2000
}

variable "redirect_throttle_burst" {
  description = "Burst capacity for the public redirect routes."
  type        = number
  default     = 5000
}

variable "admin_throttle_rate" {
  description = "Steady-state requests/sec for the admin routes (stricter)."
  type        = number
  default     = 20
}

variable "admin_throttle_burst" {
  description = "Burst capacity for the admin routes."
  type        = number
  default     = 40
}

# --- Observability -----------------------------------------------------------

variable "log_retention_days" {
  description = "CloudWatch log retention for Lambda, access, and click-event logs (SPEC.md §6.4: 90 days)."
  type        = number
  default     = 90
}

variable "p95_latency_alarm_ms" {
  description = "Redirect p95 latency alarm threshold in ms (SPEC.md §10)."
  type        = number
  default     = 500
}

variable "enumeration_alarm_threshold" {
  description = "not_found clicks per 5 min that trip the enumeration alarm (SPEC.md §10, ticket). Tuned low since there is no per-IP WAF in v1 (DECISIONS.md B-11)."
  type        = number
  default     = 200
}

# --- Safety ------------------------------------------------------------------

variable "deletion_protection" {
  description = "Enable DynamoDB deletion protection (recommended true in prod)."
  type        = bool
  default     = true
}

variable "tags" {
  description = "Extra tags merged onto all resources (in addition to the standard service/environment/data-classification/managed-by tags applied via provider default_tags)."
  type        = map(string)
  default     = {}
}
