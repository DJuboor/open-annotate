#!/usr/bin/env bash
# Renders the chart the ways people install it, and checks that mistakes are refused with an
# explanation. With kubeconform installed, it also checks the result against the Kubernetes API.
set -euo pipefail
cd "$(dirname "$0")"

render() { helm template release openannotate --namespace labels "$@"; }
# shellcheck disable=SC2054 # helm separates values with commas
production=(--set postgres.enabled=false,existingSecret=mine,storage.url=s3://bucket)
failed=0

# passes NAME PATTERN... -- ARGS: the rendered chart contains every pattern. !PATTERN must be absent.
passes() {
  local name=$1 patterns=() out
  shift
  while [ "$1" != -- ]; do patterns+=("$1"); shift; done
  shift
  if ! out=$(render "$@" 2>&1); then echo "FAILED $name: $out"; failed=1; return; fi
  for pattern in "${patterns[@]}"; do
    if [[ $pattern == !* ]]; then
      if grep -qE -- "${pattern#!}" <<< "$out"; then echo "FAILED $name: has ${pattern#!}"; failed=1; fi
    elif ! grep -qE -- "$pattern" <<< "$out"; then echo "FAILED $name: lacks $pattern"; failed=1; fi
  done
  if command -v kubeconform > /dev/null; then
    kubeconform -strict -summary=false <<< "$out" || { echo "FAILED $name: not valid"; failed=1; }
  fi
}

# refused NAME PATTERN ARGS...: rendering fails, and the message contains the pattern.
refused() {
  local name=$1 pattern=$2 out
  shift 2
  if out=$(render "$@" 2>&1); then echo "FAILED $name: accepted"; failed=1; return; fi
  grep -qE -- "$pattern" <<< "$out" || { echo "FAILED $name: says $out"; failed=1; }
}

helm lint --strict openannotate
helm lint --strict openannotate "${production[@]}"

passes trial 'kind: StatefulSet' 'type: Recreate' '!release-openannotate-worker' '!PodDisruptionBudget' \
  'claimName: release-openannotate-files' -- --set publicUrl=http://localhost:8080
passes production 'release-openannotate-worker' 'maxUnavailable: 0' 'value: "s3://bucket"' 'PodDisruptionBudget' \
  'name: mine, key: DATABASE_URL' '!StatefulSet' '!kind: Secret' '!claimName' '!OA_MODEL_SERVER' -- "${production[@]}" --set web.replicas=3
passes autoscaling 'kind: HorizontalPodAutoscaler' '!  replicas: ' -- "${production[@]}" \
  --set web.autoscaling.enabled=true,worker.autoscaling.enabled=true
passes shared-volume 'ReadWriteMany' 'release-openannotate-worker' -- \
  --set web.replicas=2,storage.volume.accessMode=ReadWriteMany
passes role 'eks.amazonaws.com/role-arn: arn:aws:iam::123456789012:role/files' -- "${production[@]}" \
  --set 'serviceAccount.annotations.eks\.amazonaws\.com/role-arn=arn:aws:iam::123456789012:role/files'
passes ingress 'host: "labels.example.com"' 'secretName: certificate' 'proxy-body-size: "0"' -- \
  --set publicUrl=https://labels.example.com,ingress.enabled=true,ingress.tlsSecret=certificate
passes models 'open-annotate-models:[0-9.]+-cuda$' 'nvidia.com/gpu: 1' 'containerPort: 8090' \
  'value: "release-openannotate.labels.svc,"' 'value: http://release-openannotate-models:8090' \
  'name: release-openannotate, key: OA_ML_KEY, optional: true' '^  OA_ML_KEY: [A-Za-z0-9]{48}$' 'value: cuda' -- \
  --set models.enabled=true
passes models-with-own-storage 'value: "release-openannotate.labels.svc,minio"' 'name: OA_ML_OFFLINE' -- \
  --set models.enabled=true,models.env.OA_ML_ALLOWED_HOSTS=minio,models.env.OA_ML_OFFLINE=true
passes models-with-sentences 'name: OA_ML_PHRASES' 'value: "falcon-perception"' -- \
  --set models.enabled=true,models.env.OA_ML_PHRASES=falcon-perception
passes models-without-gpu 'open-annotate-models:[0-9.]+$' '!nvidia.com/gpu: ' '!value: cuda' -- --set models.enabled=true,models.gpu=0,models.tolerations=null
passes models-with-own-secret 'name: mine, key: OA_ML_KEY, optional: true' -- "${production[@]}" --set models.enabled=true

refused local-files-twice 'web.replicas asks for several pods.*storage.url' --set web.replicas=2
refused local-files-scaled 'web.autoscaling and worker.autoscaling' \
  --set web.autoscaling.enabled=true,worker.autoscaling.enabled=true
refused no-database 'DATABASE_URL and OA_SECRET_KEY' --set postgres.enabled=false
refused two-databases 'postgres.enabled=false' --set existingSecret=mine
refused typing-mistake 'replica' --set web.replica=2
refused public-url-with-path 'publicUrl' --set publicUrl=https://example.com/labels
refused secret-in-env 'DATABASE_URL' --set env.DATABASE_URL=postgresql://x

[ "$failed" = 0 ] && echo "The chart renders as expected."
exit "$failed"
