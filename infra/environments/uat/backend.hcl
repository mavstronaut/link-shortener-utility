# Partial backend config for `terraform init -backend-config=backend.hcl`.
# Bucket + lock table are created by infra/bootstrap in the NON-PROD account.
bucket         = "REPLACE-nonprod-shortlink-tfstate"
key            = "shortlink/uat/terraform.tfstate"
region         = "us-east-2"
dynamodb_table = "REPLACE-nonprod-shortlink-tflock"
encrypt        = true
