<#
.SYNOPSIS
Shows the local ecommerce stack: pods, Jobs, Services, HPAs, Gateway/HTTPRoute/GatewayClass,
and the port-forward command for the NGINX Gateway Fabric data plane.
#>
[CmdletBinding()]
param()

. (Join-Path $PSScriptRoot 'common.ps1')
Set-Location -LiteralPath $script:RepoRoot

Assert-Command -Name 'kubectl'
Assert-KubeContext

$nsExists = "$(& kubectl get namespace $($script:Namespace) --ignore-not-found -o name)".Trim()
if (-not $nsExists) {
    Write-Host "Namespace '$($script:Namespace)' does not exist. Deploy with: powershell -NoProfile -ExecutionPolicy Bypass -File infra/scripts/up.ps1"
    exit 0
}

Write-Host '=== Pods ==='
Invoke-Kubectl -Arguments @('-n', $script:Namespace, 'get', 'pods', '-o', 'wide')

Write-Host '=== Deployments ==='
Invoke-Kubectl -Arguments @('-n', $script:Namespace, 'get', 'deployments', '-o', 'wide')

Write-Host '=== Services ==='
Invoke-Kubectl -Arguments @('-n', $script:Namespace, 'get', 'services', '-o', 'wide')

Write-Host '=== Jobs ==='
Invoke-Kubectl -Arguments @('-n', $script:Namespace, 'get', 'jobs', '-o', 'wide')

Write-Host '=== HorizontalPodAutoscalers ==='
Invoke-Kubectl -Arguments @('-n', $script:Namespace, 'get', 'hpa', '-o', 'wide')

Write-Host '=== Gateway API ==='
Invoke-Kubectl -Arguments @('get', 'gatewayclass', $script:GatewayClassName, '-o', 'wide')
$gatewayNames = "$(& kubectl -n $($script:Namespace) get gateway --ignore-not-found -o jsonpath='{.items[*].metadata.name}')".Trim()
if ($gatewayNames) {
    Invoke-Kubectl -Arguments @('-n', $script:Namespace, 'get', 'gateway', '-o', 'wide')
    Invoke-Kubectl -Arguments @('-n', $script:Namespace, 'get', 'httproute', '-o', 'wide')
    Write-Host '--- Gateway status conditions ---'
    foreach ($gateway in ($gatewayNames -split '\s+')) {
        $accepted = "$(& kubectl -n $($script:Namespace) get gateway $gateway -o "jsonpath={.status.conditions[?(@.type=='Accepted')].status}")".Trim()
        $programmed = "$(& kubectl -n $($script:Namespace) get gateway $gateway -o "jsonpath={.status.conditions[?(@.type=='Programmed')].status}")".Trim()
        Write-Host "  Gateway/${gateway}: Accepted=$accepted Programmed=$programmed"
    }
    $dataPlane = "$gateway-nginx"
    $dataPlaneExists = "$(& kubectl -n $($script:Namespace) get deployment $dataPlane --ignore-not-found -o name)".Trim()
    if ($dataPlaneExists) {
        Write-Host '--- NGF data plane ---'
        Invoke-Kubectl -Arguments @('-n', $script:Namespace, 'get', 'deploy,svc', $dataPlane, '-o', 'wide')
    } else {
        Write-Host "NGF data plane deployment '$dataPlane' not created yet."
    }
} else {
    Write-Host "No Gateway found in namespace '$($script:Namespace)'."
}

Write-Host '=== Recent events (last 15) ==='
Invoke-Kubectl -Arguments @('-n', $script:Namespace, 'get', 'events', '--sort-by=.lastTimestamp') | Select-Object -Last 15

Write-Host '=== Local access ==='
Write-Host "  kubectl -n $($script:Namespace) port-forward svc/$($script:GatewayDataPlaneService) 8080:80"
Write-Host '  then open http://localhost:8080 (storefront) or http://localhost:8080/healthz'
Write-Host '  Grafana/Prometheus are separate: see infra/observability and `pnpm observe:install`.'
