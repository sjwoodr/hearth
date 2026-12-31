{{- define "hearth.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}{{ .Release.Name | trunc 50 | trimSuffix "-" }}{{- else -}}{{ printf "%s-%s" .Release.Name .Chart.Name | trunc 50 | trimSuffix "-" }}{{- end -}}
{{- end -}}

{{- define "hearth.labels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/version: {{ .Values.image.tag | quote }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version }}
{{- end -}}

{{/* Selector for one component: (dict "ctx" $ "component" "api") */}}
{{- define "hearth.selector" -}}
app.kubernetes.io/name: {{ .ctx.Chart.Name }}
app.kubernetes.io/instance: {{ .ctx.Release.Name }}
app.kubernetes.io/component: {{ .component }}
{{- end -}}

{{- define "hearth.tag" -}}
{{- $tag := required "image.tag is required (a commit tag such as sha-1234abc)" .Values.image.tag -}}
{{- if has $tag (list "main" "latest") -}}{{ fail (printf "image.tag %q floats; use a commit tag (sha-<short>)" $tag) }}{{- end -}}
{{- $tag -}}
{{- end -}}

{{- define "hearth.serverImage" -}}{{ .Values.image.server.repository }}:{{ include "hearth.tag" . }}{{- end -}}
{{- define "hearth.webImage" -}}{{ .Values.image.web.repository }}:{{ include "hearth.tag" . }}{{- end -}}

{{- define "hearth.tokenSecret" -}}
{{- required "gateway.tokenSecret.name is required (a Secret holding the gateway's bearer token)" .Values.gateway.tokenSecret.name -}}
{{- end -}}

{{/* nodeSelector + tolerations for the pods that need the Ollama/data node. */}}
{{- define "hearth.placement" -}}
{{- with .Values.placement.nodeSelector }}
nodeSelector:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- with .Values.placement.tolerations }}
tolerations:
  {{- toYaml . | nindent 2 }}
{{- end }}
{{- end -}}

{{/* The data volume: a host folder or a PVC the user owns (never created by the chart). */}}
{{- define "hearth.dataVolume" -}}
{{- $p := .Values.persistence -}}
{{- if and $p.hostPath $p.existingClaim -}}{{ fail "set only one of persistence.hostPath and persistence.existingClaim" }}{{- end -}}
- name: data
{{- if $p.hostPath }}
  hostPath:
    path: {{ $p.hostPath }}
    type: Directory
{{- else if $p.existingClaim }}
  persistentVolumeClaim:
    claimName: {{ $p.existingClaim }}
{{- else }}
{{- fail "set persistence.hostPath or persistence.existingClaim: the chart never creates the database volume, so uninstalling can't delete it" }}
{{- end }}
{{- end -}}

{{- define "hearth.containerSecurity" -}}
allowPrivilegeEscalation: false
capabilities:
  drop: [ALL]
{{- end -}}

{{/* Env shared by everything that talks to the gateway. */}}
{{- define "hearth.gatewayClientEnv" -}}
- name: HEARTH_GATEWAY_URL
  value: http://{{ include "hearth.fullname" . }}-gateway:{{ .Values.gateway.port }}
- name: HEARTH_GATEWAY_TOKEN
  valueFrom:
    secretKeyRef:
      name: {{ include "hearth.tokenSecret" . }}
      key: {{ .Values.gateway.tokenSecret.key }}
{{- end -}}

{{/* The api's Pocket TTS servers (pocket-tts.yaml), one per language, when it's on. */}}
{{- define "hearth.pocketTtsEnv" -}}
{{- if .Values.pocketTts.enabled }}
{{- range .Values.pocketTts.languages }}
- name: HEARTH_POCKET_TTS_{{ upper . }}_URL
  value: http://{{ include "hearth.fullname" $ }}-pocket-tts-{{ . }}:8000
{{- end }}
{{- end }}
{{- end -}}

{{/* The image server for drawing pictures (drawing.ts), when one is set; who may draw is checked here. */}}
{{- define "hearth.drawingEnv" -}}
{{- with .Values.drawing }}
{{- if not (has .users (list "admins" "everyone")) }}
{{- fail (printf "drawing.users must be admins or everyone, not %q" (toString .users)) }}
{{- end }}
{{- if .url }}
- name: HEARTH_DRAWING_URL
  value: {{ .url | quote }}
- name: HEARTH_DRAWING_USERS
  value: {{ .users | quote }}
{{- with .catalog }}
{{- range $i, $m := . }}
{{- if not (and $m.id $m.recipe $m.models) }}
{{- fail (printf "drawing.catalog[%d] needs an id, a recipe and its models (slot: file id)" $i) }}
{{- end }}
{{- end }}
- name: HEARTH_DRAWING_CATALOG
  value: {{ toJson . | quote }}
{{- end }}
{{- range $tier := list "fast" "hires" "edit" }}
{{- with (index $.Values.drawing $tier) }}
{{- if .model }}
- name: HEARTH_DRAWING_{{ upper $tier }}
  value: {{ .model | quote }}
{{- end }}
{{- if .users }}
{{- if not (has .users (list "admins" "everyone")) }}
{{- fail (printf "drawing.%s.users must be admins or everyone, not %q" $tier (toString .users)) }}
{{- end }}
- name: HEARTH_DRAWING_{{ upper $tier }}_USERS
  value: {{ .users | quote }}
{{- end }}
{{- end }}
{{- end }}
{{- if and .recipe (not .models) }}
{{- fail "drawing.models must name the files of drawing.recipe (slot: file id)" }}
{{- end }}
{{- with .recipe }}
- name: HEARTH_DRAWING_RECIPE
  value: {{ . | quote }}
{{- end }}
{{- $pairs := list }}
{{- range $slot, $file := .models }}
{{- $pairs = append $pairs (printf "%s=%s" $slot $file) }}
{{- end }}
{{- if $pairs }}
- name: HEARTH_DRAWING_MODELS
  value: {{ join "," $pairs | quote }}
{{- end }}
{{- with .steps }}
- name: HEARTH_DRAWING_STEPS
  value: {{ . | quote }}
{{- end }}
{{- with .cfgScale }}
- name: HEARTH_DRAWING_CFG_SCALE
  value: {{ . | quote }}
{{- end }}
{{- with .apiKeySecret }}
{{- if .name }}
- name: HEARTH_DRAWING_API_KEY
  valueFrom:
    secretKeyRef: {name: {{ .name | quote }}, key: {{ .key | default "api-key" | quote }}}
{{- end }}
{{- end }}
{{- with .fallback }}
{{- if .url }}
- name: HEARTH_DRAWING_FALLBACK_URL
  value: {{ .url | quote }}
{{- with .apiKeySecret }}
{{- if .name }}
- name: HEARTH_DRAWING_FALLBACK_API_KEY
  valueFrom:
    secretKeyRef: {name: {{ .name | quote }}, key: {{ .key | default "api-key" | quote }}}
{{- end }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}
{{- end }}
{{- end -}}

{{/* The locked chats' server secret (locked-crypto.ts), for the api only: the worker never opens a locked chat. */}}
{{- define "hearth.lockedChatsEnv" -}}
{{- with .Values.lockedChats.secret }}
{{- if .name }}
- name: HEARTH_LOCKED_CHATS_SECRET
  valueFrom:
    secretKeyRef: {name: {{ .name | quote }}, key: {{ .key | default "secret" | quote }}}
{{- end }}
{{- end }}
{{- with .Values.lockedChats.searchWord }}
- name: HEARTH_LOCKED_CHATS_WORD
  value: {{ . | quote }}
{{- end }}
{{- end -}}

{{/* TZ for every hearth container, when a time zone is set. */}}
{{- define "hearth.tzEnv" -}}
{{- with .Values.timezone }}
- name: TZ
  value: {{ . | quote }}
{{- end }}
{{- end -}}
