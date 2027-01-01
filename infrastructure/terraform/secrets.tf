# Each password is made once and written straight to Secrets Manager. The values are ephemeral, so
# they are in neither the state nor the plan. Raising a version makes a new one.

locals {
  generated = merge({
    database-password = "The password of the database"
    secret-key        = "Signs links and encrypts stored credentials. Losing it means entering those again"
    admin-password    = "The first password of ${var.admin_email}"
    }, var.model_server ? {
    model-server-key = "What the app shows the model server"
  } : {})
}

ephemeral "random_password" "generated" {
  for_each = local.generated

  length  = 40
  special = false # it becomes part of an address
}

resource "aws_secretsmanager_secret" "generated" {
  for_each = local.generated

  name                    = "${var.name}/${each.key}"
  description             = each.value
  recovery_window_in_days = var.deletion_protection ? 30 : 0
}

resource "aws_secretsmanager_secret_version" "generated" {
  for_each = local.generated

  secret_id                = aws_secretsmanager_secret.generated[each.key].id
  secret_string_wo         = ephemeral.random_password.generated[each.key].result
  secret_string_wo_version = 1
}

# Read back, so that what the database gets is what is stored, also when an apply was interrupted
# between the two.
ephemeral "aws_secretsmanager_secret_version" "database_password" {
  secret_id  = aws_secretsmanager_secret.generated["database-password"].id
  version_id = aws_secretsmanager_secret_version.generated["database-password"].version_id
}

resource "aws_secretsmanager_secret" "database_url" {
  name                    = "${var.name}/database-url"
  description             = "The address of the database with its password"
  recovery_window_in_days = var.deletion_protection ? 30 : 0
}

resource "aws_secretsmanager_secret_version" "database_url" {
  secret_id = aws_secretsmanager_secret.database_url.id
  secret_string_wo = join("", [
    "postgresql://openannotate:",
    ephemeral.aws_secretsmanager_secret_version.database_password.secret_string,
    "@${aws_db_instance.main.endpoint}/openannotate?sslmode=require",
  ])
  secret_string_wo_version = 1
}
