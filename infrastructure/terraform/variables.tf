variable "name" {
  description = "Prefix of everything that is created. Give each installation in an account its own."
  type        = string
  default     = "openannotate"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,18}[a-z0-9]$", var.name))
    error_message = "Use 3 to 20 lowercase letters, digits and dashes, starting with a letter."
  }
}

variable "region" {
  description = "AWS region."
  type        = string
  default     = "us-east-1"
}

variable "size" {
  description = "small, medium or large. sizes.json says what they are, ../cost what they cost."
  type        = string
  default     = "small"

  validation {
    condition     = contains(["small", "medium", "large"], var.size)
    error_message = "Choose small, medium or large."
  }
}

variable "domain" {
  description = "The name people open, such as annotate.example.com."
  type        = string
}

variable "route53_zone_id" {
  description = "The Route 53 zone of the domain. With it, the certificate and the DNS record are made for you."
  type        = string
  default     = null
}

variable "certificate_arn" {
  description = "A certificate for the domain in ACM, when its DNS is not in Route 53."
  type        = string
  default     = null

  validation {
    condition     = (var.certificate_arn == null) != (var.route53_zone_id == null)
    error_message = "Set exactly one of route53_zone_id and certificate_arn."
  }
}

variable "admin_email" {
  description = "Sign-in of the first administrator. The password is generated, see the outputs."
  type        = string
}

variable "image" {
  description = "The container image, with a version instead of latest so that a deployment is repeatable."
  type        = string
  default     = "ghcr.io/djuboor/open-annotate:1.1.0"
}

variable "settings" {
  description = "More environment variables, named in services/api/openannotate_server/config.yaml. Not for passwords."
  type        = map(string)
  default     = {}
}

variable "secret_settings" {
  description = "Environment variables from secrets of yours: name to ARN, such as OA_SMTP_URL."
  type        = map(string)
  default     = {}
}

variable "alarm_email" {
  description = "Where alarms go. AWS sends a mail that has to be confirmed first."
  type        = string
  default     = null
}

variable "allowed_cidrs" {
  description = "Networks that may open the app. Everybody by default."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}

variable "vpc_cidr" {
  description = "Addresses of the network. Change it when it overlaps with one you connect to."
  type        = string
  default     = "10.40.0.0/16"
}

variable "deletion_protection" {
  description = "Refuse to destroy the database and the files. Turn off and apply before terraform destroy."
  type        = bool
  default     = true
}

variable "model_server" {
  description = "Run the model server on a GPU instance."
  type        = bool
  default     = false
}

variable "model_server_instance" {
  description = "Instance type of the model server. It must have an NVIDIA GPU."
  type        = string
  default     = "g6.xlarge"
}

variable "model_server_image" {
  description = "The container image of the model server."
  type        = string
  default     = "ghcr.io/djuboor/open-annotate-models:1.1.0-cuda"
}
