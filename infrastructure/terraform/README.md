# AWS

Creates a network, an encrypted Postgres (RDS), a bucket, a load balancer with TLS, containers for
web and worker on Fargate, generated passwords, logs and alarms. With `model_server = true`, also
an instance with a GPU, whose models the app connects by itself.

| Size | Web | Worker | Database | If a zone fails |
|---|---|---|---|---|
| small | 1 to 2 × 1 vCPU | 1 to 2 × 1 vCPU | db.t4g.medium | restore a backup |
| medium | 2 to 6 × 2 vCPU | 1 to 6 × 2 vCPU | db.m7g.large, standby | keeps running |
| large | 3 to 12 × 4 vCPU | 2 to 12 × 4 vCPU | db.r7g.xlarge, standby | keeps running |

[sizes.json](sizes.json) defines them. `just cost` reads the same file, and says what each costs and
[how many people it carries](../cost/README.md#how-many-people-a-size-carries). Changing the size
later is a change of one variable; the database restarts for it.

## Set up

You need Terraform 1.11 or later, AWS credentials, and a domain. If its DNS is in Route 53, give
the zone and the certificate is made for you. Otherwise request a certificate in ACM, give its ARN,
and point the domain at the `load_balancer` output with a CNAME record.

**1. A place for the state**, once per account. The state describes your installation and has to
survive your laptop.

```bash
state=my-company-terraform-state
aws s3api create-bucket --bucket $state --region us-east-1
aws s3api put-bucket-versioning --bucket $state --versioning-configuration Status=Enabled
```

Outside us-east-1, `create-bucket` also needs
`--create-bucket-configuration LocationConstraint=<region>`.

**2. The installation.**

```bash
cd infrastructure/terraform
cp terraform.tfvars.example terraform.tfvars   # then edit it
terraform init \
  -backend-config=bucket=$state -backend-config=key=openannotate.tfstate \
  -backend-config=region=us-east-1 -backend-config=use_lockfile=true
terraform apply
```

**3. Sign in** with the address in `admin_email`. This prints the first password:

```bash
eval "$(terraform output -raw admin_password_command)"
```

With `alarm_email`, AWS sends a mail with a link that has to be clicked before alarms arrive.

## Afterwards

- **Upgrade:** set `image` to the new version and apply. New containers bring the database up to
  date before they take over, and a version that does not start is rolled back.
- **More settings:** `settings` for environment variables, `secret_settings` for those that are
  secrets of yours in Secrets Manager.
- **Passwords** are not in the state. To replace the one of the database, raise
  `secret_string_wo_version` of both secrets and `password_wo_version` together, apply, and start
  new containers with `aws ecs update-service --force-new-deployment`.
- **Small has no NAT gateway.** Its containers have public addresses, and a security group that
  only lets the load balancer in. That saves about 35 dollars a month.
- **Backups:** the database can go back to any moment of the last 14 days. Deleted files can be
  brought back for 30 days.
- **Remove everything:** set `deletion_protection = false`, apply, then `terraform destroy`. This
  deletes all files, and the database without a last snapshot.

`terraform test` plans all sizes without an account.
