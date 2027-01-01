# Kubernetes

## A trial

```bash
helm install openannotate oci://ghcr.io/djuboor/charts/openannotate --namespace openannotate --create-namespace
```

From a checkout, use `infrastructure/helm/openannotate` as the chart. It starts the app, a small
Postgres and a volume for files, and makes its own passwords. The database has no backups and
only one pod can use the files, so this is not for real work.

## Production

Bring a Postgres 16 or later with the [pgvector](https://github.com/pgvector/pgvector) extension
available, and a bucket.

**1. The secret.** Its keys are environment variables, so anything secret can go in, such as
`OA_SMTP_URL`, or `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` for a bucket without a role.
`OA_ADMIN_EMAIL` and `OA_ADMIN_PASSWORD` create the first account, so that nobody else can.

```bash
kubectl create secret generic openannotate --namespace openannotate \
  --from-literal=DATABASE_URL='postgresql://user:password@postgres.example.com:5432/openannotate?sslmode=require' \
  --from-literal=OA_SECRET_KEY="$(openssl rand -base64 48)" \
  --from-literal=OA_ADMIN_EMAIL=you@example.com \
  --from-literal=OA_ADMIN_PASSWORD="$(openssl rand -base64 18)"
```

Keep a copy of `OA_SECRET_KEY`: stored credentials cannot be read without it.

**2. The values.**

```yaml
publicUrl: https://annotate.example.com
existingSecret: openannotate
postgres:
  enabled: false
storage:
  url: s3://my-bucket
  region: us-east-1
serviceAccount:
  annotations: # a role with access to the bucket, instead of keys
    eks.amazonaws.com/role-arn: arn:aws:iam::123456789012:role/openannotate
web:
  autoscaling:
    enabled: true
worker:
  replicas: 2
ingress:
  enabled: true
  className: nginx
  annotations:
    nginx.ingress.kubernetes.io/proxy-body-size: "0"
    cert-manager.io/cluster-issuer: letsencrypt
  tlsSecret: openannotate-certificate
```

```bash
helm upgrade --install openannotate oci://ghcr.io/djuboor/charts/openannotate \
  --namespace openannotate --values values.yaml --wait
```

The role needs `s3:ListBucket` on the bucket, and `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject`
and `s3:AbortMultipartUpload` on what is in it. Browsers load files from the bucket directly, so
it also needs a CORS rule for your address, like the one in
[storage.tf](../terraform/storage.tf). `storage.proxy=true` avoids that by sending files through
the app.

## Good to know

- **Database connections.** Each web process and each worker uses up to 20. Eight web pods with
  two processes and four workers need 400. Put PgBouncer in front, with
  `env.OA_DB_PGBOUNCER=true`, when that is more than your database allows.
- **Upgrades.** Each new pod first brings the database up to date; the others wait for it. Then
  pods are replaced one by one.
- **A changed secret** needs `kubectl rollout restart deployment --namespace openannotate`.
- **Argo CD and other tools that render charts themselves** cannot read the passwords that the
  trial made, and would replace them. Use `existingSecret` there.
- **Uninstalling** keeps the volumes and the trial's Secret, because the data is useless without
  them. Delete them yourself when you are sure.
- **The model server:** `models.enabled=true` runs it on a node with an NVIDIA GPU and driver 580 or
  later, and the app connects it by itself. In a Secret of your own, `OA_ML_KEY` is the key between
  the two: make one with `openssl rand -hex 24`. Without it, every pod of the cluster that reaches
  the model server may use it. `models.env.OA_ML_PHRASES=falcon-perception` adds
  [a model that reads sentences](../../docs/models.md#sentences).

[values.yaml](openannotate/values.yaml) explains every value. `just test-infra` checks the chart.
