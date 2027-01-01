# An instance with a GPU that runs the model server, because Fargate has no GPUs.

data "aws_ssm_parameter" "gpu_ami" {
  count = var.model_server ? 1 : 0

  # Amazon Linux 2023 with the NVIDIA driver, Docker and the container toolkit.
  name = "/aws/service/deeplearning/ami/x86_64/base-oss-nvidia-driver-gpu-amazon-linux-2023/latest/ami-id"
}

resource "aws_security_group" "model_server" {
  count = var.model_server ? 1 : 0

  name        = "${var.name}-model-server"
  description = "Model server, for the app only"
  vpc_id      = aws_vpc.main.id
}

resource "aws_vpc_security_group_ingress_rule" "model_server_from_app" {
  count = var.model_server ? 1 : 0

  security_group_id            = aws_security_group.model_server[0].id
  referenced_security_group_id = aws_security_group.app.id
  ip_protocol                  = "tcp"
  from_port                    = 8090
  to_port                      = 8090
}

resource "aws_vpc_security_group_egress_rule" "model_server" {
  count = var.model_server ? 1 : 0

  security_group_id = aws_security_group.model_server[0].id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
}

# For a shell on the instance without an open port: aws ssm start-session --target <instance>
data "aws_iam_policy_document" "instances" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "model_server" {
  count = var.model_server ? 1 : 0

  name_prefix        = "${var.name}-models-"
  assume_role_policy = data.aws_iam_policy_document.instances.json
}

resource "aws_iam_role_policy_attachment" "model_server_shell" {
  count = var.model_server ? 1 : 0

  role       = aws_iam_role.model_server[0].name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

data "aws_iam_policy_document" "model_server" {
  count = var.model_server ? 1 : 0

  statement {
    actions   = ["secretsmanager:GetSecretValue"]
    resources = [aws_secretsmanager_secret.generated["model-server-key"].arn]
  }
}

resource "aws_iam_role_policy" "model_server" {
  count = var.model_server ? 1 : 0

  name   = "key"
  role   = aws_iam_role.model_server[0].id
  policy = data.aws_iam_policy_document.model_server[0].json
}

resource "aws_iam_instance_profile" "model_server" {
  count = var.model_server ? 1 : 0

  name_prefix = "${var.name}-models-"
  role        = aws_iam_role.model_server[0].name
}

resource "aws_instance" "model_server" {
  count = var.model_server ? 1 : 0

  ami                         = data.aws_ssm_parameter.gpu_ami[0].insecure_value
  instance_type               = var.model_server_instance
  subnet_id                   = local.private ? aws_subnet.private[0].id : aws_subnet.public[0].id
  associate_public_ip_address = !local.private
  vpc_security_group_ids      = [aws_security_group.model_server[0].id]
  iam_instance_profile        = aws_iam_instance_profile.model_server[0].name
  user_data_replace_on_change = true

  user_data = <<-SCRIPT
    #!/bin/bash
    set -euo pipefail
    systemctl enable --now docker
    # A new role takes some seconds until it may read.
    until key=$(aws secretsmanager get-secret-value --region ${var.region} --output text \
      --query SecretString --secret-id ${aws_secretsmanager_secret.generated["model-server-key"].name}); do
      sleep 5
    done
    docker run --detach --name models --restart always --gpus all \
      --env OA_ML_DEVICE=cuda --env OA_ML_KEY="$key" \
      --publish 8090:8090 --volume models:/models ${var.model_server_image}
  SCRIPT

  root_block_device {
    volume_type = "gp3"
    volume_size = 100
    encrypted   = true
  }

  metadata_options {
    http_tokens = "required"
  }

  lifecycle {
    ignore_changes = [ami] # a newer image must not replace a running server by itself
  }

  depends_on = [
    aws_route.nat,
    aws_iam_role_policy.model_server,
    aws_secretsmanager_secret_version.generated,
  ]
}
