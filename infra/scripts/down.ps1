<#
.SYNOPSIS
Tears down the ecommerce application namespace.

.DESCRIPTION
Default: deletes only the 'ecommerce' namespace (app workloads, Postgres PVC, secrets,
Gateway, HTTPRoute, migration Jobs). Add-ons and monitoring are kept.

-All: additionally uninstalls the monitoring stack (Helm releases in namespace monitoring),
NGINX Gateway Fabric, metrics-server, and removes the Gateway API / NGF CRDs and Gateway API
admission policies. Local Docker images are left intact.
#>
[CmdletBinding()]
param([switch]$All)

. (Join-Path $PSScriptRoot 'common.ps1')
Set-Location -LiteralPath $script:RepoRoot

Assert-Command -Name 'kubectl'
Assert-KubeContext

Write-Host "=== Deleting namespace '$($script:Namespace)' ==="
Invoke-Kubectl -Arguments @('delete', 'namespace', $script:Namespace, '--ignore-not-found=true', '--wait=true', '--timeout=180s')
Write-Host "Namespace '$($script:Namespace)' removed (or was already absent)."

if (-not $All) {
    Write-Host 'Add-ons and monitoring were kept. Re-run with -All to uninstall add-ons and monitoring.'
    return
}

Assert-Command -Name 'helm'

Write-Host ''
Write-Host '=== -All: uninstalling monitoring (namespace monitoring) ==='
$monitoringNs = "$(& kubectl get namespace monitoring --ignore-not-found -o name)".Trim()
if ($monitoringNs) {
    $releases = @(& helm list -n monitoring -q)
    if ($LASTEXITCODE -ne 0) { throw 'helm list in namespace monitoring failed.' }
    foreach ($release in $releases) {
        $name = "$release".Trim()
        if ($name) {
            Write-Host "  helm uninstall $name -n monitoring"
            Invoke-Helm -Arguments @('uninstall', $name, '--namespace', 'monitoring', '--wait', '--timeout', '300s')
        }
    }
    Invoke-Kubectl -Arguments @('delete', 'namespace', 'monitoring', '--ignore-not-found=true', '--wait=true', '--timeout=180s')
} else {
    Write-Host '  Namespace monitoring is not present; skipping.'
}

Write-Host '=== -All: uninstalling NGINX Gateway Fabric ==='
$ngfNs = "$(& kubectl get namespace nginx-gateway --ignore-not-found -o name)".Trim()
if ($ngfNs) {
    $releases = @(& helm list -n nginx-gateway -q)
    if ($LASTEXITCODE -ne 0) { throw 'helm list in namespace nginx-gateway failed.' }
    foreach ($release in $releases) {
        $name = "$release".Trim()
        if ($name) {
            Write-Host "  helm uninstall $name -n nginx-gateway"
            Invoke-Helm -Arguments @('uninstall', $name, '--namespace', 'nginx-gateway', '--wait', '--timeout', '180s')
        }
    }
    Invoke-Kubectl -Arguments @('delete', 'namespace', 'nginx-gateway', '--ignore-not-found=true', '--wait=true', '--timeout=180s')
} else {
    Write-Host '  Namespace nginx-gateway is not present; skipping.'
}

Write-Host '=== -All: uninstalling metrics-server ==='
$releases = @(& helm list -n kube-system -q)
if ($LASTEXITCODE -ne 0) { throw 'helm list in namespace kube-system failed.' }
if (@($releases | Where-Object { "$_".Trim() -eq 'metrics-server' }).Count -gt 0) {
    Invoke-Helm -Arguments @('uninstall', 'metrics-server', '--namespace', 'kube-system', '--wait', '--timeout', '180s')
} else {
    Write-Host '  Release metrics-server is not present; skipping.'
}

Write-Host '=== -All: removing Gateway API + NGF CRDs and admission policies ==='
$crdNames = @(& kubectl get crd -o name)
if ($LASTEXITCODE -ne 0) { throw 'kubectl get crd failed.' }
$gatewayCrds = @($crdNames | Where-Object { $_ -match 'gateway\.(networking\.k8s\.io|nginx\.org)$' })
if ($gatewayCrds.Count -gt 0) {
    $deleteArgs = @('delete') + $gatewayCrds + @('--ignore-not-found=true', '--wait=true', '--timeout=120s')
    Invoke-Kubectl -Arguments $deleteArgs
} else {
    Write-Host '  No Gateway API / NGF CRDs are present.'
}
Invoke-Kubectl -Arguments @('delete', 'validatingadmissionpolicy', 'safe-upgrades.gateway.networking.k8s.io', '--ignore-not-found=true')
Invoke-Kubectl -Arguments @('delete', 'validatingadmissionpolicybinding', 'safe-upgrades.gateway.networking.k8s.io', '--ignore-not-found=true')

Write-Host ''
Write-Host '=== -All teardown complete ==='
Write-Host 'Local Docker images were left intact. Remove them with:'
Write-Host '  docker rmi ecommerce-gateway:local ecommerce-inventory:local ecommerce-payments:local'
Write-Host 'Note: kube-prometheus-stack CRDs (monitoring.coreos.com) may remain; they are reused on the next install.'
