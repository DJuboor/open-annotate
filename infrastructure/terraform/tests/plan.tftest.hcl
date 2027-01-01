# Plans every size with the real provider and made-up credentials, so it needs no account and no
# network: planning something new asks AWS nothing, except for the two lookups replaced below.

provider "aws" {
  region                      = "us-east-1"
  access_key                  = "none"
  secret_key                  = "none"
  skip_credentials_validation = true
  skip_metadata_api_check     = true
  skip_region_validation      = true
  skip_requesting_account_id  = true
}

override_data {
  target = data.aws_availability_zones.available
  values = { names = ["us-east-1a", "us-east-1b", "us-east-1c"] }
}

override_data {
  target = data.aws_ssm_parameter.gpu_ami
  values = { insecure_value = "ami-0123456789abcdef0" }
}

variables {
  domain          = "annotate.example.com"
  certificate_arn = "arn:aws:acm:us-east-1:123456789012:certificate/0"
  admin_email     = "admin@example.com"
}

run "small" {
  command = plan

  assert {
    condition     = length(aws_nat_gateway.main) == 0 && aws_ecs_service.main["web"].network_configuration[0].assign_public_ip
    error_message = "Without a NAT gateway, containers need public addresses to reach the registry."
  }
  assert {
    condition     = !aws_db_instance.main.multi_az && aws_db_instance.main.storage_encrypted
    error_message = "The small size has one encrypted database."
  }
  assert {
    condition     = length(aws_instance.model_server) == 0 && length(aws_acm_certificate.main) == 0
    error_message = "The model server and the certificate are only made when asked for."
  }
}

run "medium" {
  command = plan

  variables {
    size = "medium"
  }

  assert {
    condition     = length(aws_route.nat) == 2 && !aws_ecs_service.main["worker"].network_configuration[0].assign_public_ip
    error_message = "Containers are private, and both zones reach the internet through the one gateway."
  }
  assert {
    condition     = aws_db_instance.main.multi_az && aws_ecs_service.main["web"].desired_count == 2
    error_message = "One failure must stop neither the database nor the app."
  }
}

run "large_with_everything" {
  command = plan

  variables {
    size            = "large"
    certificate_arn = null
    route53_zone_id = "Z0123456789ABCDEFGHIJ"
    alarm_email     = "ops@example.com"
    model_server    = true
    allowed_cidrs   = ["203.0.113.0/24", "198.51.100.0/24"]
    secret_settings = { OA_SMTP_URL = "arn:aws:secretsmanager:us-east-1:123456789012:secret:smtp" }
  }

  # AWS decides these. The plan needs one to exist.
  override_resource {
    target          = aws_acm_certificate.main
    override_during = plan
    values = {
      arn = "arn:aws:acm:us-east-1:123456789012:certificate/1"
      domain_validation_options = [{
        domain_name           = "annotate.example.com"
        resource_record_name  = "_check.annotate.example.com"
        resource_record_type  = "CNAME"
        resource_record_value = "_check.acm-validations.aws"
      }]
    }
  }

  assert {
    condition     = length(aws_nat_gateway.main) == 2 && length(aws_vpc_security_group_ingress_rule.web) == 4
    error_message = "Each zone has its own gateway, and each network may open both ports."
  }
  assert {
    condition     = aws_instance.model_server[0].metadata_options[0].http_tokens == "required"
    error_message = "The model server must not hand out its role to whoever makes it fetch an address."
  }
  assert {
    condition     = strcontains(aws_instance.model_server[0].user_data, var.model_server_image)
    error_message = "The instance starts the model server."
  }
  assert {
    condition     = strcontains(aws_instance.model_server[0].user_data, "openannotate/model-server-key") && contains(keys(aws_secretsmanager_secret.generated), "model-server-key")
    error_message = "The model server and the app have a key that was made for them."
  }
}

run "certificate_or_zone_is_required" {
  command = plan

  variables {
    certificate_arn = null
  }

  expect_failures = [var.certificate_arn]
}
