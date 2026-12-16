<#
.SYNOPSIS
Installs or upgrades the trimmed kube-prometheus-stack observability stack for the ecommerce showcase.

.DESCRIPTION
Idempotent and safe to re-run from the repo root (also wired as `pnpm observe:install`):
  1. verifies kubectl context and Helm, refreshes the prometheus-community repo (with retries)
  2. helm upgrade --install release 'monitoring' in namespace 'monitoring' (kube-prometheus-stack 96.3.0)
  3. waits for Prometheus Operator, Prometheus, kube-state-metrics, node-exporter and Grafana rollouts
  4. ensures namespace 'ecommerce' exists, applies the ecommerce PodMonitor in namespace 'monitoring'
     (so ecommerce namespace deletion does not remove it) and deletes any legacy PodMonitor copy in 'ecommerce'
  5. applies the dashboard ConfigMap (labeled grafana_dashboard=1) from grafana/ecommerce-dashboard.json
  6. verifies Grafana serves the provisioned 'Ecommerce Showcase' dashboard through a temporary port-forward
  7. prints the port-forward commands for Grafana (http://localhost:3001, admin/admin) and Prometheus (http://localhost:9090)

Does not switch kubectl contexts, modify app manifests, or leave port-forwards running.
#>[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$ScriptDir = $PSScriptRoot
$RepoRoot = (Resolve-Path (Join-Path $ScriptDir '..\..')).Path
$ToolsDir = Join-Path $RepoRoot '.tools'
$env:PATH = "$ToolsDir;$env:PATH"

$ExpectedKubeContext = 'docker-desktop'
$MonitoringNamespace = 'monitoring'
$ReleaseName = 'monitoring'
$ChartRepoName = 'prometheus-community'
$ChartRepoUrl = 'https://prometheus-community.github.io/helm-charts'
$ChartName = "$ChartRepoName/kube-prometheus-stack"
$ChartVersion = '96.3.0'
$ValuesPath = Join-Path $ScriptDir 'helm\kube-prometheus-stack-values.yaml'
$PodMonitorPath = Join-Path $ScriptDir 'manifests\podmonitor.yaml'
$PodMonitorName = 'ecommerce-services'
$DashboardPath = Join-Path $ScriptDir 'grafana\ecommerce-dashboard.json'
$DashboardConfigMap = 'ecommerce-dashboard'
$DashboardUid = 'ecommerce-showcase'
$EcommerceNamespace = 'ecommerce'
$GrafanaService = 'monitoring-grafana'
$GrafanaAdminUser = 'admin'
$GrafanaAdminPassword = 'admin'

$script:Helm = Join-Path $ToolsDir 'helm.exe'

function Write-Step {
    param([Parameter(Mandatory = $true)][string]$Message)
    Write-Host ''
    Write-Host "==> $Message" -ForegroundColor Cyan
}

function Assert-Command {
    param([Parameter(Mandatory = $true)][string]$Name)
    if (-not (Get-Command -Name $Name -ErrorAction SilentlyContinue)) {
        throw "Required command '$Name' was not found on PATH."
    }
}

function Invoke-HelmWithRetry {
    param(
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [Parameter(Mandatory = $true)][string]$Description,
        [int]$MaxAttempts = 3
    )
    for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
        & $script:Helm @Arguments
        if ($LASTEXITCODE -eq 0) { return }
        $exitCode = $LASTEXITCODE
        if ($attempt -lt $MaxAttempts) {
            Write-Warning "$Description failed (helm exit code $exitCode, attempt $attempt/$MaxAttempts). Retrying in 5s..."
            Start-Sleep -Seconds 5
        } else {
            throw "$Description failed after $MaxAttempts attempt(s) (helm exit code $exitCode)."
        }
    }
}

function Wait-ForRollout {
    param(
        [Parameter(Mandatory = $true)][string]$Kind,
        [Parameter(Mandatory = $true)][string]$Name,
        [int]$TimeoutSeconds = 300
    )
    Write-Host "  Waiting for $Kind/$Name..."
    & kubectl -n $MonitoringNamespace rollout status "$Kind/$Name" "--timeout=${TimeoutSeconds}s"
    if ($LASTEXITCODE -ne 0) {
        throw "$Kind/$Name did not become ready within ${TimeoutSeconds}s. Inspect with: kubectl -n $MonitoringNamespace get pods -o wide"
    }
}

function Get-GrafanaSidecarLog {
    param([int]$Tail = 200)
    # Best effort: never fail the install because a log line could not be read (for example while
    # an old Grafana pod is still terminating after a rollout).
    $previous = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $podName = "$(& kubectl -n $MonitoringNamespace get pods -l 'app.kubernetes.io/name=grafana' --field-selector=status.phase=Running -o jsonpath='{.items[0].metadata.name}' 2>$null)".Trim()
        if ($LASTEXITCODE -ne 0 -or -not $podName) { return @() }
        return @(& kubectl -n $MonitoringNamespace logs $podName -c grafana-sc-dashboard "--tail=$Tail" 2>$null)
    } catch {
        return @()
    } finally {
        $ErrorActionPreference = $previous
    }
}

function Get-FreeTcpPort {
    $listener = New-Object System.Net.Sockets.TcpListener -ArgumentList ([System.Net.IPAddress]::Loopback), 0
    try {
        $listener.Start()
        return $listener.LocalEndpoint.Port
    } finally {
        $listener.Stop()
    }
}

function Test-GrafanaDashboardProvisioned {
    param([int]$TimeoutSeconds = 90)
    $port = Get-FreeTcpPort
    $baseUrl = "http://127.0.0.1:$port"
    $auth = 'Basic ' + [Convert]::ToBase64String([System.Text.Encoding]::ASCII.GetBytes("${GrafanaAdminUser}:${GrafanaAdminPassword}"))
    $headers = @{ Authorization = $auth }
    $portForward = $null
    try {
        $portForward = Start-Process -FilePath 'kubectl' -ArgumentList @('port-forward', '-n', $MonitoringNamespace, "svc/$GrafanaService", "${port}:80") -PassThru -WindowStyle Hidden
        $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
        $lastError = 'no response yet'
        while ((Get-Date) -lt $deadline) {
            if ($portForward.HasExited) {
                throw "kubectl port-forward to Grafana exited unexpectedly (exit code $($portForward.ExitCode))."
            }
            try {
                $response = Invoke-RestMethod -Uri "$baseUrl/api/dashboards/uid/$DashboardUid" -Headers $headers -TimeoutSec 5
                $panelCount = @($response.dashboard.panels).Count
                if ($panelCount -gt 0) {
                    Write-Host "  Grafana API: dashboard '$($response.dashboard.title)' provisioned (uid=$DashboardUid, panels=$panelCount, version=$($response.dashboard.version))."
                    return
                }
                $lastError = 'dashboard response had no panels'
            } catch {
                $lastError = $_.Exception.Message
            }
            Start-Sleep -Seconds 2
        }
        throw "Grafana API did not report dashboard '$DashboardUid' within ${TimeoutSeconds}s ($lastError)."
    } finally {
        if ($portForward -and -not $portForward.HasExited) {
            Stop-Process -Id $portForward.Id -Force -ErrorAction SilentlyContinue
            Start-Sleep -Milliseconds 300
        }
    }
}

try {
    Assert-Command -Name 'kubectl'
    if (-not (Test-Path -LiteralPath $script:Helm)) {
        $helmCommand = Get-Command -Name 'helm' -ErrorAction SilentlyContinue
        if (-not $helmCommand) {
            throw "helm was not found at '$($script:Helm)' or on PATH. Expected Helm at .tools\helm.exe."
        }
        $script:Helm = $helmCommand.Source
    }
    foreach ($requiredFile in @($ValuesPath, $PodMonitorPath, $DashboardPath)) {
        if (-not (Test-Path -LiteralPath $requiredFile)) { throw "Required file not found: $requiredFile" }
    }

    Write-Step 'Checking kubectl context'
    $context = & kubectl config current-context
    if ($LASTEXITCODE -ne 0 -or -not $context) { throw 'Unable to read the kubectl current context. Is kubectl configured?' }
    $context = "$context".Trim()
    if ($context -ne $ExpectedKubeContext) {
        throw "kubectl context is '$context' but this project expects '$ExpectedKubeContext'. Select that context manually; this script never switches contexts."
    }
    Write-Host "  Context: $context"

    Write-Step "Refreshing Helm repo '$ChartRepoName'"
    Invoke-HelmWithRetry -Arguments @('repo', 'add', $ChartRepoName, $ChartRepoUrl, '--force-update') -Description 'helm repo add' -MaxAttempts 3
    Invoke-HelmWithRetry -Arguments @('repo', 'update', $ChartRepoName) -Description 'helm repo update' -MaxAttempts 3

    Write-Step "Installing/upgrading $ChartName $ChartVersion as release '$ReleaseName' in namespace '$MonitoringNamespace'"
    Invoke-HelmWithRetry -Arguments @('upgrade', '--install', $ReleaseName, $ChartName, '--namespace', $MonitoringNamespace, '--create-namespace', '--version', $ChartVersion, '--values', $ValuesPath) -Description 'helm upgrade --install kube-prometheus-stack' -MaxAttempts 2

    Write-Step 'Waiting for monitoring stack rollouts'
    Wait-ForRollout -Kind 'deployment' -Name 'monitoring-kube-prometheus-operator' -TimeoutSeconds 240
    Wait-ForRollout -Kind 'statefulset' -Name 'prometheus-monitoring-kube-prometheus-prometheus' -TimeoutSeconds 300
    Wait-ForRollout -Kind 'deployment' -Name 'monitoring-kube-state-metrics' -TimeoutSeconds 240
    Wait-ForRollout -Kind 'daemonset' -Name 'monitoring-prometheus-node-exporter' -TimeoutSeconds 240
    Wait-ForRollout -Kind 'deployment' -Name 'monitoring-grafana' -TimeoutSeconds 300

    Write-Step "Ensuring namespace '$EcommerceNamespace' exists"
    $namespaceYaml = & kubectl create namespace $EcommerceNamespace --dry-run=client -o yaml
    if ($LASTEXITCODE -ne 0) { throw "Could not render namespace manifest for '$EcommerceNamespace' (kubectl exit code $LASTEXITCODE)." }
    $namespaceYaml | & kubectl apply -f -
    if ($LASTEXITCODE -ne 0) { throw "Could not apply namespace '$EcommerceNamespace' (kubectl exit code $LASTEXITCODE)." }

    Write-Step "Applying ecommerce PodMonitor '$PodMonitorName' to namespace '$MonitoringNamespace' (scrapes pods labeled metrics=enabled in namespace '$EcommerceNamespace', port http, path /metrics)"
    $podMonitorApplied = $false
    for ($attempt = 1; $attempt -le 3; $attempt++) {
        & kubectl apply -f $PodMonitorPath
        if ($LASTEXITCODE -eq 0) { $podMonitorApplied = $true; break }
        if ($attempt -lt 3) {
            Write-Warning "PodMonitor apply failed (kubectl exit code $LASTEXITCODE, attempt $attempt/3). Retrying in 3s..."
            Start-Sleep -Seconds 3
        }
    }
    if (-not $podMonitorApplied) { throw 'Failed to apply the ecommerce PodMonitor manifest.' }

    # Older revisions of this script created the PodMonitor in namespace ecommerce, where down.ps1
    # deleted it together with the namespace. Remove any legacy copy so pods are never scraped twice.
    try {
        $legacyPodMonitor = @(& kubectl -n $EcommerceNamespace delete podmonitor $PodMonitorName --ignore-not-found 2>$null)
        if ($LASTEXITCODE -eq 0 -and (($legacyPodMonitor -join ' ') -match 'deleted')) {
            Write-Host "  Removed legacy PodMonitor $EcommerceNamespace/$PodMonitorName (now managed in $MonitoringNamespace)."
        }
    } catch {
        Write-Warning "Could not check for a legacy PodMonitor in namespace '$EcommerceNamespace': $($_.Exception.Message)"
    }

    Write-Step "Applying Grafana dashboard ConfigMap '$DashboardConfigMap' in namespace '$MonitoringNamespace'"
    $configMapYaml = & kubectl create configmap $DashboardConfigMap -n $MonitoringNamespace "--from-file=ecommerce-dashboard.json=$DashboardPath" --dry-run=client -o yaml
    if ($LASTEXITCODE -ne 0) { throw "Could not render dashboard ConfigMap (kubectl exit code $LASTEXITCODE)." }
    $configMapYaml | & kubectl apply -f -
    if ($LASTEXITCODE -ne 0) { throw "Could not apply dashboard ConfigMap (kubectl exit code $LASTEXITCODE)." }
    & kubectl label configmap $DashboardConfigMap -n $MonitoringNamespace grafana_dashboard=1 --overwrite
    if ($LASTEXITCODE -ne 0) { throw "Could not label dashboard ConfigMap (kubectl exit code $LASTEXITCODE)." }

    Write-Step 'Verifying Grafana provisioning (pod ready + dashboard served by Grafana API)'
    & kubectl -n $MonitoringNamespace get pods -l 'app.kubernetes.io/name=grafana' --field-selector=status.phase=Running -o wide
    $sidecarLog = @(Get-GrafanaSidecarLog -Tail 200)
    $dashboardLogLine = @($sidecarLog | Where-Object { $_ -match 'ecommerce-dashboard\.json' })
    if ($dashboardLogLine.Count -gt 0) {
        Write-Host "  Sidecar: $($dashboardLogLine[$dashboardLogLine.Count - 1])"
    }
    Test-GrafanaDashboardProvisioned -TimeoutSeconds 90

    Write-Host ''
    Write-Host '=== Observability stack ready ===' -ForegroundColor Green
    Write-Host "  Release  : $ReleaseName (namespace $MonitoringNamespace, chart $ChartName $ChartVersion)"
    Write-Host "  PodMonitor: $MonitoringNamespace/$PodMonitorName (scrapes pods labeled metrics=enabled in namespace $EcommerceNamespace, port http, /metrics, 15s; survives ecommerce namespace recreation)"
    Write-Host "  Dashboard : Ecommerce Showcase (uid $DashboardUid), loaded from ConfigMap $MonitoringNamespace/$DashboardConfigMap"
    Write-Host ''
    Write-Host 'Port-forward commands (run in separate terminals; stop with Ctrl+C):'
    Write-Host '  Grafana    : kubectl -n monitoring port-forward svc/monitoring-grafana 3001:80'
    Write-Host '               http://localhost:3001   user: admin   password: admin'
    Write-Host '  Prometheus : kubectl -n monitoring port-forward svc/monitoring-kube-prometheus-prometheus 9090:9090'
    Write-Host '               http://localhost:9090'
    Write-Host ''
    Write-Host 'Next steps:'
    Write-Host '  Deploy the ecommerce stack: powershell -NoProfile -ExecutionPolicy Bypass -File infra/scripts/deploy.ps1'
    Write-Host '  Generate load            : powershell -NoProfile -ExecutionPolicy Bypass -File infra/load/run.ps1'
    Write-Host '  Notes and checks         : infra/observability/README.md'
} catch {
    Write-Host ''
    Write-Host "ERROR: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
