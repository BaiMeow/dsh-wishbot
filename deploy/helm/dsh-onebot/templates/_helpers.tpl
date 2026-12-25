{{- define "dsh-onebot.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "dsh-onebot.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "dsh-onebot.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "dsh-onebot.labels" -}}
helm.sh/chart: {{ include "dsh-onebot.chart" . }}
{{ include "dsh-onebot.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "dsh-onebot.selectorLabels" -}}
app.kubernetes.io/name: {{ include "dsh-onebot.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "dsh-onebot.dshHomeClaim" -}}
{{- if .Values.persistence.dshHome.existingClaim -}}
{{ .Values.persistence.dshHome.existingClaim }}
{{- else -}}
{{ include "dsh-onebot.fullname" . }}-dsh-home
{{- end -}}
{{- end -}}

{{- define "dsh-onebot.workspaceClaim" -}}
{{- if .Values.persistence.workspace.existingClaim -}}
{{ .Values.persistence.workspace.existingClaim }}
{{- else -}}
{{ include "dsh-onebot.fullname" . }}-workspace
{{- end -}}
{{- end -}}

{{- define "dsh-onebot.overlayName" -}}
{{ include "dsh-onebot.fullname" . }}-overlay
{{- end -}}

{{- define "dsh-onebot.secretName" -}}
{{ include "dsh-onebot.fullname" . }}-secrets
{{- end -}}

{{- define "dsh-onebot.overlay" -}}
- insert:
    - id: onebot
      name: 'dsh-wishbot'
      config:
{{ toYaml .Values.onebot.config | indent 8 }}
    - id: preset-atri
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: atri
        order: 0
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: ''
              complete: true
              includeRuntimeContext: false
          - id: agent-instructions
            name: '@deepseek-ai/dsh-agent-instructions'
            config:
              maxBytes: 65536
          - id: tool-bash
            name: '@deepseek-ai/dsh-tool-bash'
            disabled: !!js process.platform === 'win32'
          - id: tool-fs
            name: '@deepseek-ai/dsh-tool-fs'
          - id: tool-fs-search
            name: '@deepseek-ai/dsh-tool-fs-search'
            config:
              sampleOverCapGlobResults: false
          - id: tool-web
            name: '@deepseek-ai/dsh-tool-web'
            config:
              fetch: true
              searchTimeoutMs: 60000
          - id: compaction
            name: cordis:group
            group: true
            isolate:
              compaction: true
              toolResultPruner: true
            config:
              - id: compaction-basic
                name: '@deepseek-ai/dsh-compaction-basic'
              - id: command-compact
                name: '@deepseek-ai/dsh-command-compact'
              - id: tool-result-pruner
                name: '@deepseek-ai/dsh-compaction-tool-result-pruner'
                config:
                  thresholdChars: 8192
                  headChars: 4096
                  tailChars: 1024
{{- $providers := default (dict) .Values.dsh.providers }}
{{- range $routeId, $profile := $providers }}
    - id: {{ printf "llm-pi-ai-%s" ($routeId | replace "_" "-" | lower) | quote }}
      name: '@deepseek-ai/dsh-llm-pi-ai/provider'
      config:
        provider: {{ $routeId | quote }}
{{- range $k, $v := $profile }}
{{- if ne $k "provider" }}
{{ toYaml (dict $k $v) | indent 8 }}
{{- end }}
{{- end }}
{{- end }}
- id: system-prompt
  config:
    personaPrefix: ''
- id: harness-dev-context
  disabled: true
- id: skill-office
  disabled: true
- id: agent-preset-registry
  disabled: false
  config:
    default: atri
- id: agent-default-model
  name: '@deepseek-ai/dsh-agent-default-model'
  config:
    provider: {{ .Values.dsh.model.provider | quote }}
    model: {{ .Values.dsh.model.name | quote }}
{{- if .Values.dsh.model.reasoningEffort }}
    reasoningEffort: {{ .Values.dsh.model.reasoningEffort | quote }}
{{- end }}
- id: llm-deepseek
  name: '@deepseek-ai/dsh-llm-deepseek-api-key'
  config:
    apiKeyEnv: {{ .Values.dsh.model.apiKeyEnv | default "DEEPSEEK_API_KEY" | quote }}
{{- if .Values.dsh.model.baseURL }}
    baseURL: {{ .Values.dsh.model.baseURL | quote }}
{{- end }}
{{- $wt := default (dict) .Values.dsh.webTools }}
{{- $sp := default "" $wt.searchProvider }}
{{- $fp := default "" $wt.fetchProvider }}
{{- if or $sp $fp }}
- id: web
  name: '@deepseek-ai/dsh-web'
  config:
    fetchProvider: {{ default "http" $fp | quote }}
{{- if $sp }}
    searchProvider: {{ $sp | quote }}
{{- end }}
{{- end }}
{{- $dsApi := default (dict) $wt.deepseekApi }}
{{- if or $dsApi.searchBilling $dsApi.fetchBilling $dsApi.searchBaseURL $dsApi.searchApiKeyEnv $dsApi.fetchBaseURL $dsApi.fetchApiKeyEnv }}
- id: web-deepseek-api
  name: '@deepseek-ai/dsh-web-deepseek-api'
  config:
{{- if $dsApi.searchBilling }}
    searchBilling: {{ $dsApi.searchBilling | quote }}
{{- end }}
{{- if $dsApi.fetchBilling }}
    fetchBilling: {{ $dsApi.fetchBilling | quote }}
{{- end }}
{{- if $dsApi.searchBaseURL }}
    searchBaseURL: {{ $dsApi.searchBaseURL | quote }}
{{- end }}
{{- if $dsApi.searchApiKeyEnv }}
    searchApiKeyEnv: {{ $dsApi.searchApiKeyEnv | quote }}
{{- end }}
{{- if $dsApi.fetchBaseURL }}
    fetchBaseURL: {{ $dsApi.fetchBaseURL | quote }}
{{- end }}
{{- if $dsApi.fetchApiKeyEnv }}
    fetchApiKeyEnv: {{ $dsApi.fetchApiKeyEnv | quote }}
{{- end }}
{{- end }}
{{- with .Values.dsh.extraPatch }}
{{ toYaml . }}
{{- end }}
{{- end -}}
