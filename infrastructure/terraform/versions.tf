terraform {
  required_version = ">= 1.11" # passwords are write-only arguments, which keeps them out of the state

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.7"
    }
  }

  # Where the state is kept is given to `terraform init`, see README.md. The state holds no
  # passwords, but it does describe the whole installation.
  backend "s3" {}
}

provider "aws" {
  region = var.region

  default_tags {
    tags = {
      Application = "openannotate"
      Name        = var.name
      ManagedBy   = "terraform"
    }
  }
}
