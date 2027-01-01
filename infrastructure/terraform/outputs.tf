output "url" {
  description = "Where the app is."
  value       = "https://${var.domain}"
}

output "load_balancer" {
  description = "What the DNS record of the domain must point to (CNAME), when it is not in Route 53."
  value       = aws_lb.main.dns_name
}

output "admin_password_command" {
  description = "Prints the first password of the administrator. Change it after signing in."
  value       = "aws secretsmanager get-secret-value --region ${var.region} --secret-id ${aws_secretsmanager_secret.generated["admin-password"].name} --query SecretString --output text"
}

output "bucket" {
  description = "Where files are kept."
  value       = aws_s3_bucket.files.bucket
}

output "alarm_topic" {
  description = "Subscribe chat or paging to this SNS topic."
  value       = aws_sns_topic.alarms.arn
}

output "model_server_url" {
  description = "Where the model server is. The app connects it by itself."
  value       = var.model_server ? "http://${aws_instance.model_server[0].private_ip}:8090" : null
}
