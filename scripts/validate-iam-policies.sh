#!/usr/bin/env bash
#
# Validate the module's IAM policy templates with AWS IAM Access Analyzer
# (accessanalyzer:ValidatePolicy) — the authoritative check that every action,
# resource, and condition key exists and is supported (SPEC.md §6.3). This is
# the blocking gate: it fails on any ERROR or SECURITY_WARNING finding.
#
# The templates in infra/modules/shortlink/iam-policies are the SAME documents
# Terraform renders via templatefile(), so validating them here validates what
# is actually deployed. Rendering uses representative sample ARNs.
#
# Usage: AWS_PROFILE=<profile> scripts/validate-iam-policies.sh [region]
# Requires: aws CLI with credentials (read-only ValidatePolicy calls).

set -euo pipefail

REGION="${1:-${AWS_REGION:-us-east-2}}"
POLICY_DIR="$(cd "$(dirname "$0")/../infra/modules/shortlink/iam-policies" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
ENVIRONMENT="uat"

TABLE_ARN="arn:aws:dynamodb:${REGION}:${ACCOUNT_ID}:table/shortlink-${ENVIRONMENT}-links"
ORG_INDEX_ARN="${TABLE_ARN}/index/org_id-index"
REUSE_INDEX_ARN="${TABLE_ARN}/index/active-reuse-index"
EVENT_BUS_ARN="arn:aws:events:${REGION}:${ACCOUNT_ID}:event-bus/shortlink-${ENVIRONMENT}-events"
LOG_GROUP_ARN="arn:aws:logs:${REGION}:${ACCOUNT_ID}:log-group:/aws/lambda/shortlink-${ENVIRONMENT}-redirect"

render() {
  sed \
    -e "s|\${account_id}|${ACCOUNT_ID}|g" \
    -e "s|\${region}|${REGION}|g" \
    -e "s|\${environment}|${ENVIRONMENT}|g" \
    -e "s|\${table_arn}|${TABLE_ARN}|g" \
    -e "s|\${org_index_arn}|${ORG_INDEX_ARN}|g" \
    -e "s|\${reuse_index_arn}|${REUSE_INDEX_ARN}|g" \
    -e "s|\${event_bus_arn}|${EVENT_BUS_ARN}|g" \
    -e "s|\${log_group_arn}|${LOG_GROUP_ARN}|g" \
    "$1"
}

validate() {
  local name="$1" file="$2" type="$3"
  shift 3
  local ignore=("$@") # issue codes inapplicable to this document class
  render "$file" > "${TMP}/${name}.json"
  echo "== ${name} (${type}) =="
  aws accessanalyzer validate-policy \
    --region "$REGION" \
    --policy-type "$type" \
    --policy-document "file://${TMP}/${name}.json" \
    --output json | python3 "$(dirname "$0")/print_findings.py" "${ignore[@]}"
}

FAIL=0
# Trust policies have no Resource element by design; MISSING_RESOURCE is not
# applicable when validating them under the RESOURCE_POLICY type.
validate "assume_role" "${POLICY_DIR}/assume_role.json.tftpl" "RESOURCE_POLICY" "MISSING_RESOURCE" || FAIL=1
validate "redirect_policy" "${POLICY_DIR}/redirect_policy.json.tftpl" "IDENTITY_POLICY" || FAIL=1
validate "admin_policy" "${POLICY_DIR}/admin_policy.json.tftpl" "IDENTITY_POLICY" || FAIL=1
validate "health_policy" "${POLICY_DIR}/health_policy.json.tftpl" "IDENTITY_POLICY" || FAIL=1

if [ "$FAIL" -ne 0 ]; then
  echo "IAM policy validation FAILED (ERROR/SECURITY_WARNING findings above)."
  exit 1
fi
echo "ValidatePolicy passed (no ERROR/SECURITY_WARNING findings)."

# --- Runtime authorization simulation ---------------------------------------
# ValidatePolicy cannot tell whether a policy actually authorizes the operations
# the functions perform (e.g. a condition key a service does not populate makes
# an Allow fail closed). simulate-custom-policy evaluates the rendered policy
# under realistic runtime context (region + secure transport, NO aws:ResourceTag)
# and asserts each action is allowed/denied as intended — catching both
# fail-closed and over-permissive policies.
echo ""
echo "== runtime authorization simulation =="

simulate() {
  local policyfile="$1" resource="$2" expected="$3"
  shift 3
  echo "-- $(basename "$policyfile") on $(basename "$resource") (expect ${expected}): $* --"
  aws iam simulate-custom-policy \
    --policy-input-list "$(cat "$policyfile")" \
    --action-names "$@" \
    --resource-arns "$resource" \
    --context-entries \
    "ContextKeyName=aws:RequestedRegion,ContextKeyType=string,ContextKeyValues=${REGION}" \
    "ContextKeyName=aws:SecureTransport,ContextKeyType=boolean,ContextKeyValues=true" \
    --output json | python3 "$(dirname "$0")/print_simulate.py" "$expected"
}

REDIRECT_JSON="${TMP}/redirect_policy.json"
ADMIN_JSON="${TMP}/admin_policy.json"

# Redirect: exactly GetItem + UpdateItem on the table, nothing more.
simulate "$REDIRECT_JSON" "$TABLE_ARN" allowed dynamodb:GetItem dynamodb:UpdateItem || FAIL=1
simulate "$REDIRECT_JSON" "$TABLE_ARN" denied dynamodb:PutItem dynamodb:Query dynamodb:DeleteItem dynamodb:Scan || FAIL=1
simulate "$REDIRECT_JSON" "$ORG_INDEX_ARN" denied dynamodb:Query || FAIL=1

# Admin: item ops on the table + Query on both indexes; no Scan/Delete.
simulate "$ADMIN_JSON" "$TABLE_ARN" allowed dynamodb:GetItem dynamodb:PutItem dynamodb:UpdateItem || FAIL=1
simulate "$ADMIN_JSON" "$ORG_INDEX_ARN" allowed dynamodb:Query || FAIL=1
simulate "$ADMIN_JSON" "$REUSE_INDEX_ARN" allowed dynamodb:Query || FAIL=1
simulate "$ADMIN_JSON" "$TABLE_ARN" denied dynamodb:Scan dynamodb:DeleteItem || FAIL=1

if [ "$FAIL" -ne 0 ]; then
  echo "IAM authorization simulation FAILED (a policy fails closed or over-grants)."
  exit 1
fi
echo "IAM policy validation + authorization simulation passed."
