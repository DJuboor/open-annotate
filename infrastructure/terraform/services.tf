locals {
  # What both services run with. The app itself reads S3 credentials from the task role.
  settings = merge({
    OA_PUBLIC_URL    = "https://${var.domain}"
    OA_ADMIN_EMAIL   = var.admin_email
    OA_STORAGE_URL   = "s3://${aws_s3_bucket.files.bucket}"
    AWS_REGION       = var.region
    OA_INLINE_WORKER = "false"
    # The load balancer adds the address of the client to what the client sent. Trusting everybody
    # would believe the client.
    FORWARDED_ALLOW_IPS = var.vpc_cidr
    }, var.model_server ? {
    OA_MODEL_SERVER = "http://${aws_instance.model_server[0].private_ip}:8090"
  } : {}, var.settings)

  secrets = merge({
    DATABASE_URL      = aws_secretsmanager_secret.database_url.arn
    OA_SECRET_KEY     = aws_secretsmanager_secret.generated["secret-key"].arn
    OA_ADMIN_PASSWORD = aws_secretsmanager_secret.generated["admin-password"].arn
    }, var.model_server ? {
    OA_MODEL_SERVER_KEY = aws_secretsmanager_secret.generated["model-server-key"].arn
  } : {}, var.secret_settings)

  services = {
    web = {
      size    = local.size.web
      command = ["up", "--host", "0.0.0.0", "--workers", tostring(local.size.web.processes)]
      ports   = [{ containerPort = 8080, hostPort = 8080, protocol = "tcp" }]
    }
    worker = {
      size    = local.size.worker
      command = ["worker"]
      ports   = []
    }
  }

  container = {
    image       = var.image
    environment = [for name, value in local.settings : { name = name, value = value }]
    secrets     = [for name, arn in local.secrets : { name = name, valueFrom = arn }]
    linuxParameters = {
      initProcessEnabled = true
      capabilities       = { drop = ["ALL"] }
    }
  }
}

resource "aws_ecs_cluster" "main" {
  name = var.name
}

resource "aws_cloudwatch_log_group" "main" {
  for_each = local.services

  name              = "/${var.name}/${each.key}"
  retention_in_days = 30
}

resource "aws_ecs_task_definition" "main" {
  for_each = local.services

  family                   = "${var.name}-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = each.value.size.vcpu * 1024
  memory                   = each.value.size.memory_gb * 1024
  execution_role_arn       = aws_iam_role.start.arn
  task_role_arn            = aws_iam_role.app.arn

  runtime_platform {
    cpu_architecture        = "ARM64" # a fifth cheaper than X86_64
    operating_system_family = "LINUX"
  }

  # For the videos and archives that jobs work on.
  ephemeral_storage {
    size_in_gib = 50
  }

  container_definitions = jsonencode([
    for name in ["migrate", each.key] : merge(local.container, {
      name = name
      # The database is brought up to date before anything uses it. When several tasks start
      # together, the others wait for the first.
      command      = name == "migrate" ? ["migrate"] : each.value.command
      essential    = name != "migrate"
      dependsOn    = name == "migrate" ? [] : [{ containerName = "migrate", condition = "SUCCESS" }]
      portMappings = name == "migrate" ? [] : each.value.ports
      stopTimeout  = 60
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.main[each.key].name
          awslogs-region        = var.region
          awslogs-stream-prefix = name
        }
      }
    })
  ])
}

resource "aws_ecs_service" "main" {
  for_each = local.services

  name            = each.key
  cluster         = aws_ecs_cluster.main.id
  task_definition = aws_ecs_task_definition.main[each.key].arn
  desired_count   = each.value.size.min
  launch_type     = "FARGATE"
  propagate_tags  = "SERVICE"

  health_check_grace_period_seconds = each.key == "web" ? 180 : null

  # A version that does not start is replaced by the one before it.
  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = local.private ? aws_subnet.private[*].id : aws_subnet.public[*].id
    security_groups  = [aws_security_group.app.id]
    assign_public_ip = !local.private
  }

  dynamic "load_balancer" {
    for_each = each.value.ports

    content {
      target_group_arn = aws_lb_target_group.web.arn
      container_name   = each.key
      container_port   = load_balancer.value.containerPort
    }
  }

  lifecycle {
    ignore_changes = [desired_count] # autoscaling decides
  }

  depends_on = [
    aws_lb_listener.https,
    aws_route.nat,
    aws_iam_role_policy.start,
    aws_iam_role_policy.app,
    aws_secretsmanager_secret_version.generated,
    aws_secretsmanager_secret_version.database_url,
  ]
}

resource "aws_appautoscaling_target" "main" {
  for_each = local.services

  service_namespace  = "ecs"
  resource_id        = "service/${aws_ecs_cluster.main.name}/${aws_ecs_service.main[each.key].name}"
  scalable_dimension = "ecs:service:DesiredCount"
  min_capacity       = each.value.size.min
  max_capacity       = each.value.size.max
}

resource "aws_appautoscaling_policy" "cpu" {
  for_each = local.services

  name               = "cpu"
  policy_type        = "TargetTrackingScaling"
  service_namespace  = aws_appautoscaling_target.main[each.key].service_namespace
  resource_id        = aws_appautoscaling_target.main[each.key].resource_id
  scalable_dimension = aws_appautoscaling_target.main[each.key].scalable_dimension

  target_tracking_scaling_policy_configuration {
    target_value       = 65
    scale_in_cooldown  = 300
    scale_out_cooldown = 60

    predefined_metric_specification {
      predefined_metric_type = "ECSServiceAverageCPUUtilization"
    }
  }
}
