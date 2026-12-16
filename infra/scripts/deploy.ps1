<#
.SYNOPSIS
Deploys or re-deploys the ecommerce showcase stack on Docker Desktop Kubernetes.

.DESCRIPTION
Safe to re-run. Order of operations:
  1. apply namespace, local Postgres, local DB secrets; wait for Postgres
  2. delete stale migration/seed Jobs
  3. apply the Kustomize local overlay (apps, services, HPAs, Gateway API, Jobs)
  4. wait for the migration/seed Jobs to complete (logs are shown on failure)
  5. wait for gateway/inventory/payments rollouts
  6. best-effort wait for Gateway/HTTPRoute acceptance and the NGF data plane
  7. print status and the exact port-forward command for http://localhost:8080

Prerequisites: add-ons installed (install-addons.ps1) and images built (build-images.ps1).
Because local images use the mutable ':local' tag, existing app Deployments are restarted
after apply so rebuilt images are picked up by the running pods.
#>
[CmdletBinding()]
param()

. (Join-Path $PSScriptRoot 'common.ps1')
Set-Location -LiteralPath $script:RepoRoot

Assert-Command -Name 'kubectl'
Assert-KubeContext

$gatewayClassExists = "$(& kubectl get gatewayclass $($script:GatewayClassName) --ignore-not-found -o name)".Trim()
if (-not $gatewayClassExists) {
    throw "GatewayClass '$($script:GatewayClassName)' was not found. Run infra/scripts/install-addons.ps1 (or up.ps1) first."
}

function Show-JobLogs {
    param([Parameter(Mandatory = $true)][string]$Name)
    Write-Host "--- logs for Job '$Name' ---"
    & kubectl -n $script:Namespace logs -l "job-name=$Name" --all-containers=true --tail=80 --prefix=true
}

function Wait-ForJob {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [int]$TimeoutSeconds = 240
    )
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        $completeOutput = & kubectl -n $script:Namespace get job $Name -o "jsonpath={.status.conditions[?(@.type=='Complete')].status}"
        if ($LASTEXITCODE -ne 0) { throw "Job '$Name' was not found in namespace '$($script:Namespace)'." }
        $failedOutput = & kubectl -n $script:Namespace get job $Name -o "jsonpath={.status.conditions[?(@.type=='Failed')].status}"
        $complete = "$completeOutput".Trim()
        $failed = "$failedOutput".Trim()
        if ($complete -eq 'True') {
            Write-Host "  Job $Name completed."
            return
        }
        if ($failed -eq 'True') {
            Show-JobLogs -Name $Name
            throw "Job '$Name' failed."
        }
        Start-Sleep -Seconds 2
    }
    Show-JobLogs -Name $Name
    throw "Timed out after ${TimeoutSeconds}s waiting for Job '$Name' to complete."
}

function Wait-ForResourceCondition {
    param(
        [Parameter(Mandatory = $true)][string]$Kind,
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)][string]$ConditionType,
        [int]$TimeoutSeconds = 120
    )
    # Gateway conditions live at .status.conditions; HTTPRoute conditions live under each parent.
    if ($Kind -eq 'httproute') {
        $jsonpath = "jsonpath={.status.parents[*].conditions[?(@.type=='$ConditionType')].status}"
    } else {
        $jsonpath = "jsonpath={.status.conditions[?(@.type=='$ConditionType')].status}"
    }
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    while ((Get-Date) -lt $deadline) {
        $value = & kubectl -n $script:Namespace get $Kind $Name -o $jsonpath
        if ($LASTEXITCODE -ne 0) { return $false }
        $statuses = @("$value".Trim() -split '\s+' | Where-Object { $_ })
        if ($statuses.Count -gt 0 -and @($statuses | Where-Object { $_ -ne 'True' }).Count -eq 0) { return $true }
        Start-Sleep -Seconds 2
    }
    return $false
}

try {
    Write-Host '=== [1/6] Namespace, local Postgres, and local DB secrets ==='
    Invoke-Kubectl -Arguments @('apply', '-f', 'infra/k8s/base/namespace.yaml')
    Invoke-Kubectl -Arguments @('apply', '-f', 'infra/k8s/overlays/local/postgres.yaml', '-f', 'infra/k8s/overlays/local/secrets.yaml')
    Wait-ForDeployment -Name 'postgres' -TimeoutSeconds 180
    Write-Host 'Postgres is ready.'

    # Record existing app Deployments before applying so rebuilt ':local' images get rolled out.
    $existingDeployments = @()
    foreach ($name in $script:AppServices) {
        $found = "$(& kubectl -n $script:Namespace get deployment $name --ignore-not-found -o name)".Trim()
        if ($found) { $existingDeployments += $name }
    }

    Write-Host '=== [2/6] Removing stale migration + seed Jobs ==='
    Invoke-Kubectl -Arguments @('-n', $script:Namespace, 'delete', 'job', 'migrate-gateway', 'migrate-inventory', 'migrate-payments', '--ignore-not-found=true', '--cascade=foreground', '--wait=true', '--timeout=120s')

    Write-Host '=== [3/6] Applying manifests (infra/k8s/overlays/local) ==='
    Invoke-Kubectl -Arguments @('apply', '-k', 'infra/k8s/overlays/local')

    if ($existingDeployments.Count -gt 0) {
        Write-Host "Restarting existing Deployments to pick up rebuilt ':local' images: $($existingDeployments -join ', ')"
        foreach ($name in $existingDeployments) {
            Invoke-Kubectl -Arguments @('-n', $script:Namespace, 'rollout', 'restart', "deployment/$name")
        }
    }

    Write-Host '=== [4/6] Waiting for migration + seed Jobs ==='
    foreach ($job in $script:MigrationJobs) {
        Wait-ForJob -Name $job -TimeoutSeconds 240
    }

    Write-Host '=== [5/6] Waiting for app rollouts ==='
    foreach ($name in $script:AppServices) {
        Write-Host "  Waiting for deployment/$name..."
        Wait-ForDeployment -Name $name -TimeoutSeconds 240
    }

    Write-Host '=== [6/6] Waiting for Gateway API resources (best effort) ==='
    foreach ($condition in @('Accepted', 'Programmed')) {
        if (Wait-ForResourceCondition -Kind 'gateway' -Name $script:GatewayName -ConditionType $condition -TimeoutSeconds 120) {
            Write-Host "  Gateway/$($script:GatewayName): $condition=True"
        } else {
            Write-Host "  WARNING: Gateway/$($script:GatewayName): $condition was not True within 120s."
        }
    }
    foreach ($condition in @('Accepted', 'ResolvedRefs')) {
        if (Wait-ForResourceCondition -Kind 'httproute' -Name 'ecommerce' -ConditionType $condition -TimeoutSeconds 60) {
            Write-Host "  HTTPRoute/ecommerce: $condition=True"
        } else {
            Write-Host "  WARNING: HTTPRoute/ecommerce: $condition was not True within 60s."
        }
    }

    $dataPlaneName = $script:GatewayDataPlaneService
    $dataPlaneDeadline = (Get-Date).AddSeconds(120)
    $dataPlaneFound = $false
    while ((Get-Date) -lt $dataPlaneDeadline) {
        $found = "$(& kubectl -n $script:Namespace get deployment $dataPlaneName --ignore-not-found -o name)".Trim()
        if ($found) { $dataPlaneFound = $true; break }
        Start-Sleep -Seconds 2
    }
    if ($dataPlaneFound) {
        & kubectl -n $script:Namespace rollout status "deployment/$dataPlaneName" --timeout=120s
        if ($LASTEXITCODE -ne 0) {
            Write-Host "  WARNING: NGF data plane deployment '$dataPlaneName' is not ready yet."
        } else {
            Write-Host "  NGF data plane deployment '$dataPlaneName' is ready."
        }
    } else {
        Write-Host "  WARNING: NGF data plane deployment '$dataPlaneName' was not created within 120s."
    }

    Write-Host ''
    Write-Host '=== Deployment summary ==='
    Invoke-Kubectl -Arguments @('-n', $script:Namespace, 'get', 'pods', '-o', 'wide')
    Invoke-Kubectl -Arguments @('-n', $script:Namespace, 'get', 'deploy,svc,hpa', '-o', 'wide')
    Invoke-Kubectl -Arguments @('-n', $script:Namespace, 'get', 'jobs', '-o', 'wide')
    Invoke-Kubectl -Arguments @('-n', $script:Namespace, 'get', 'gateway,httproute', '-o', 'wide')
    Invoke-Kubectl -Arguments @('-n', $script:Namespace, 'get', 'svc', $dataPlaneName, '--ignore-not-found', '-o', 'wide')
    Invoke-Kubectl -Arguments @('get', 'gatewayclass', $script:GatewayClassName)

    Write-Host ''
    Write-Host '=== Local access (NGF data plane Service is ClusterIP; use kubectl port-forward) ==='
    Write-Host "  kubectl -n $($script:Namespace) port-forward svc/$dataPlaneName 8080:80"
    Write-Host '  Storefront/API : http://localhost:8080'
    Write-Host '  Health         : http://localhost:8080/healthz'
    Write-Host '  Metrics        : http://localhost:8080/metrics'
    Write-Host '  Stack status   : powershell -NoProfile -ExecutionPolicy Bypass -File infra/scripts/status.ps1'
}
catch {
    Write-Host ''
    Write-Host "ERROR: $($_.Exception.Message)" -ForegroundColor Red
    Show-LocalDiagnostics
    throw
}
