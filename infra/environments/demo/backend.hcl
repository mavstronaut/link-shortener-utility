# Partial backend config. Same NON-PROD account as uat, distinct state key.
bucket         = "REPLACE-nonprod-shortlink-tfstate"
key            = "shortlink/demo/terraform.tfstate"
region         = "us-east-2"
dynamodb_table = "REPLACE-nonprod-shortlink-tflock"
encrypt        = true
