resource "aws_db_subnet_group" "main" {
  name       = var.name
  subnet_ids = aws_subnet.private[*].id
}

resource "aws_db_parameter_group" "main" {
  name_prefix = "${var.name}-"
  family      = "postgres17"

  # The defaults assume disks that turn. The rest of the memory settings follow the instance.
  parameter {
    name  = "random_page_cost"
    value = "1.1"
  }
  parameter {
    name  = "work_mem"
    value = "16384" # kB
  }
  parameter {
    name  = "log_min_duration_statement"
    value = "1000" # ms
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_db_instance" "main" {
  identifier     = var.name
  engine         = "postgres"
  engine_version = "17"
  instance_class = local.size.database.instance
  multi_az       = local.size.database.multi_az

  db_name             = "openannotate"
  username            = "openannotate"
  password_wo         = ephemeral.aws_secretsmanager_secret_version.database_password.secret_string
  password_wo_version = 1

  storage_type          = "gp3"
  storage_encrypted     = true
  allocated_storage     = local.size.database.storage_gb
  max_allocated_storage = local.size.database.storage_gb * 10

  db_subnet_group_name   = aws_db_subnet_group.main.name
  vpc_security_group_ids = [aws_security_group.database.id]
  parameter_group_name   = aws_db_parameter_group.main.name

  apply_immediately               = true # instead of in the next maintenance window
  backup_retention_period         = 14
  copy_tags_to_snapshot           = true
  auto_minor_version_upgrade      = true
  performance_insights_enabled    = true
  enabled_cloudwatch_logs_exports = ["postgresql"]

  deletion_protection       = var.deletion_protection
  skip_final_snapshot       = !var.deletion_protection
  final_snapshot_identifier = "${var.name}-final"
}
