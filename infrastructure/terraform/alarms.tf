# Few alarms, each of which means that people notice or soon will.

locals {
  alarms = {
    app-is-down = {
      description = "No web container answers. Look at the log group /${var.name}/web."
      namespace   = "AWS/ApplicationELB", metric = "HealthyHostCount", statistic = "Minimum"
      dimensions  = { LoadBalancer = aws_lb.main.arn_suffix, TargetGroup = aws_lb_target_group.web.arn_suffix }
      below       = 1, minutes = 1, times = 3, missing = "breaching"
    }
    server-errors = {
      description = "The app answered more than 10 requests in 5 minutes with an error. Look at /${var.name}/web."
      namespace   = "AWS/ApplicationELB", metric = "HTTPCode_Target_5XX_Count", statistic = "Sum"
      dimensions  = { LoadBalancer = aws_lb.main.arn_suffix }
      above       = 10, minutes = 5, times = 1, missing = "notBreaching"
    }
    app-is-slow = {
      description = "One in twenty requests takes more than 2 seconds. Check the load of the database first."
      namespace   = "AWS/ApplicationELB", metric = "TargetResponseTime", statistic = "p95"
      dimensions  = { LoadBalancer = aws_lb.main.arn_suffix }
      above       = 2, minutes = 5, times = 3, missing = "notBreaching"
    }
    worker-is-down = {
      description = "No worker runs, so imports and exports wait. Look at /${var.name}/worker."
      namespace   = "AWS/ECS", metric = "CPUUtilization", statistic = "SampleCount"
      dimensions  = { ClusterName = aws_ecs_cluster.main.name, ServiceName = aws_ecs_service.main["worker"].name }
      below       = 1, minutes = 5, times = 2, missing = "breaching"
    }
    database-is-busy = {
      description = "The database uses more than 85% of its processors. Performance Insights shows which statements."
      namespace   = "AWS/RDS", metric = "CPUUtilization", statistic = "Average"
      dimensions  = { DBInstanceIdentifier = aws_db_instance.main.identifier }
      above       = 85, minutes = 5, times = 3, missing = "breaching"
    }
    database-is-full = {
      description = "The database has less than 5 GB left. It grows by itself up to ten times its first size."
      namespace   = "AWS/RDS", metric = "FreeStorageSpace", statistic = "Minimum"
      dimensions  = { DBInstanceIdentifier = aws_db_instance.main.identifier }
      below       = 5 * pow(1024, 3), minutes = 5, times = 1, missing = "notBreaching"
    }
    database-lacks-memory = {
      description = "The database has less than 200 MB of free memory. A larger instance is due."
      namespace   = "AWS/RDS", metric = "FreeableMemory", statistic = "Average"
      dimensions  = { DBInstanceIdentifier = aws_db_instance.main.identifier }
      below       = 200 * pow(1024, 2), minutes = 5, times = 3, missing = "notBreaching"
    }
  }
}

resource "aws_sns_topic" "alarms" {
  name = "${var.name}-alarms"
}

resource "aws_sns_topic_subscription" "email" {
  count = var.alarm_email == null ? 0 : 1

  topic_arn = aws_sns_topic.alarms.arn
  protocol  = "email"
  endpoint  = var.alarm_email
}

resource "aws_cloudwatch_metric_alarm" "main" {
  for_each = local.alarms

  alarm_name        = "${var.name}-${each.key}"
  alarm_description = each.value.description
  namespace         = each.value.namespace
  metric_name       = each.value.metric
  dimensions        = each.value.dimensions

  statistic           = startswith(each.value.statistic, "p") ? null : each.value.statistic
  extended_statistic  = startswith(each.value.statistic, "p") ? each.value.statistic : null
  comparison_operator = can(each.value.below) ? "LessThanThreshold" : "GreaterThanThreshold"
  threshold           = try(each.value.below, each.value.above)
  period              = each.value.minutes * 60
  evaluation_periods  = each.value.times
  treat_missing_data  = each.value.missing

  alarm_actions = [aws_sns_topic.alarms.arn]
  ok_actions    = [aws_sns_topic.alarms.arn]
}
