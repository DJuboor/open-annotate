{{- define "oa.name" -}}
{{- if contains .Chart.Name .Release.Name }}{{ .Release.Name | trunc 50 | trimSuffix "-" }}{{ else }}{{ printf "%s-%s" .Release.Name .Chart.Name | trunc 50 | trimSuffix "-" }}{{ end }}
{{- end }}

{{- define "oa.selector" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "oa.labels" -}}
{{ include "oa.selector" . }}
app.kubernetes.io/version: {{ .Values.image.tag | default .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ .Chart.Name }}-{{ .Chart.Version }}
{{- end }}

{{/* The Secret that holds DATABASE_URL and OA_SECRET_KEY. */}}
{{- define "oa.secret" -}}
{{ .Values.existingSecret | default (include "oa.name" .) }}
{{- end }}

{{/* What the app and its model server both know. A Secret of your own can go without it. */}}
{{- define "oa.modelKey" -}}
valueFrom:
  secretKeyRef: { name: {{ include "oa.secret" . }}, key: OA_ML_KEY, optional: true }
{{- end }}

{{- define "oa.serviceAccount" -}}
{{- if .Values.serviceAccount.create }}{{ .Values.serviceAccount.name | default (include "oa.name" .) }}{{ else }}{{ .Values.serviceAccount.name | default "default" }}{{ end }}
{{- end }}

{{/* "true" when only one pod can reach the files. */}}
{{- define "oa.singlePod" -}}
{{- if and (not .Values.storage.url) (ne .Values.storage.volume.accessMode "ReadWriteMany") }}true{{ end }}
{{- end }}

{{/* Combinations that would lose data or not start, refused with what to do instead. */}}
{{- define "oa.validate" -}}
{{- if and (not .Values.postgres.enabled) (not .Values.existingSecret) }}
{{- fail "\n\npostgres.enabled is false, so the app needs your database. Create a Secret with the keys DATABASE_URL and OA_SECRET_KEY and name it in existingSecret.\n" }}
{{- end }}
{{- if and .Values.postgres.enabled .Values.existingSecret }}
{{- fail "\n\nexistingSecret already says which database to use. Set postgres.enabled=false, or leave existingSecret empty to use the Postgres of this chart.\n" }}
{{- end }}
{{- if include "oa.singlePod" . }}
{{- $many := list }}
{{- if gt (int .Values.web.replicas) 1 }}{{ $many = append $many "web.replicas" }}{{ end }}
{{- if gt (int .Values.worker.replicas) 1 }}{{ $many = append $many "worker.replicas" }}{{ end }}
{{- if .Values.web.autoscaling.enabled }}{{ $many = append $many "web.autoscaling" }}{{ end }}
{{- if .Values.worker.autoscaling.enabled }}{{ $many = append $many "worker.autoscaling" }}{{ end }}
{{- if $many }}
{{- fail (printf "\n\n%s asks for several pods, but files are on a volume that one pod can use, so each pod would miss the files of the others. Set storage.url to a bucket, such as s3://my-bucket, or storage.volume.accessMode to ReadWriteMany if your storage class supports it.\n" (join " and " $many)) }}
{{- end }}
{{- end }}
{{- end }}

{{/* Everything the pods of web and worker share. Call with (dict "root" $ "part" "web"). */}}
{{- define "oa.pod" -}}
{{- $root := .root }}{{- $part := index $root.Values .part }}
serviceAccountName: {{ include "oa.serviceAccount" $root }}
automountServiceAccountToken: false
{{- with $root.Values.imagePullSecrets }}
imagePullSecrets: {{- toYaml . | nindent 2 }}
{{- end }}
securityContext:
  runAsNonRoot: true
  runAsUser: 10001
  runAsGroup: 10001
  fsGroup: 10001
  fsGroupChangePolicy: OnRootMismatch
  seccompProfile: { type: RuntimeDefault }
terminationGracePeriodSeconds: 60
topologySpreadConstraints:
  - maxSkew: 1
    topologyKey: kubernetes.io/hostname
    whenUnsatisfiable: ScheduleAnyway
    labelSelector:
      matchLabels:
        {{- include "oa.selector" $root | nindent 8 }}
        app.kubernetes.io/component: {{ .part }}
{{- with $root.Values.nodeSelector }}
nodeSelector: {{- toYaml . | nindent 2 }}
{{- end }}
{{- with $root.Values.tolerations }}
tolerations: {{- toYaml . | nindent 2 }}
{{- end }}
{{- with $root.Values.affinity }}
affinity: {{- toYaml . | nindent 2 }}
{{- end }}
initContainers:
  # Runs before every new pod. When several start together, the others wait for the first.
  - name: migrate
    args: [migrate]
    {{- include "oa.container" $root | nindent 4 }}
    resources: {{- toYaml $part.resources | nindent 6 }}
volumes:
  - name: data
    {{- if $root.Values.storage.url }}
    emptyDir: {}
    {{- else }}
    persistentVolumeClaim:
      claimName: {{ include "oa.name" $root }}-files
    {{- end }}
  - name: temporary
    emptyDir:
      sizeLimit: {{ $root.Values.worker.temporarySpace }}
{{- end }}

{{/* What the containers of these pods share. */}}
{{- define "oa.container" -}}
image: {{ .Values.image.repository }}:{{ .Values.image.tag | default .Chart.AppVersion }}
imagePullPolicy: {{ .Values.image.pullPolicy }}
securityContext:
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  capabilities: { drop: [ALL] }
envFrom:
  - secretRef:
      name: {{ include "oa.secret" . }}
env:
  # Named one by one, so that a pod does not start without them: the app would make up its own.
  - name: DATABASE_URL
    valueFrom:
      secretKeyRef: { name: {{ include "oa.secret" . }}, key: DATABASE_URL }
  - name: OA_SECRET_KEY
    valueFrom:
      secretKeyRef: { name: {{ include "oa.secret" . }}, key: OA_SECRET_KEY }
  - name: OA_PUBLIC_URL
    value: {{ .Values.publicUrl | quote }}
  - name: OA_INTERNAL_URL
    value: http://{{ include "oa.name" . }}.{{ .Release.Namespace }}.svc:{{ .Values.service.port }}
  - name: OA_INLINE_WORKER
    value: {{ include "oa.singlePod" . | default "false" | quote }}
  - name: OA_WORKER_CONCURRENCY
    value: {{ .Values.worker.concurrency | quote }}
  {{- if and .Values.models.enabled (not .Values.env.OA_MODEL_SERVER) }}
  - name: OA_MODEL_SERVER
    value: http://{{ include "oa.name" . }}-models:8090
  - name: OA_MODEL_SERVER_KEY
    {{- include "oa.modelKey" . | nindent 4 }}
  {{- end }}
  # The networks of clusters. Trusting everybody would let clients invent their address.
  - name: FORWARDED_ALLOW_IPS
    value: 10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,100.64.0.0/10,fc00::/7
  {{- with .Values.storage }}
  {{- if .url }}
  - name: OA_STORAGE_URL
    value: {{ .url | quote }}
  - name: OA_STORAGE_PROXY
    value: {{ .proxy | quote }}
  - name: AWS_REGION
    value: {{ .region | quote }}
  {{- with .endpoint }}
  - name: OA_STORAGE_ENDPOINT
    value: {{ . | quote }}
  {{- end }}
  {{- end }}
  {{- end }}
  {{- range $name, $value := .Values.env }}
  - name: {{ $name }}
    value: {{ $value | quote }}
  {{- end }}
volumeMounts:
  - { name: data, mountPath: /data }
  - { name: temporary, mountPath: /tmp }
{{- end }}
