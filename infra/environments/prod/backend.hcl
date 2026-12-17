# Partial backend config. PROD account — fully separate state from non-prod.
bucket         = "REPLACE-prod-shortlink-tfstate"
key            = "shortlink/prod/terraform.tfstate"
region         = "us-east-2"
dynamodb_table = "REPLACE-prod-shortlink-tflock"
encrypt        = true
