<#
.SYNOPSIS
One-command local bring-up: build images, install add-ons, deploy the stack.

.DESCRIPTION
Runs build-images.ps1, install-addons.ps1, and deploy.ps1 in order as child PowerShell
processes, stopping at the first failure. All three steps are idempotent, so re-running up.ps1
rebuilds the images, converges the add-ons, and re-deploys the stack.
#>
[CmdletBinding()]
param()

. (Join-Path $PSScriptRoot 'common.ps1')
Set-Location -LiteralPath $script:RepoRoot

Assert-Command -Name 'kubectl'
Assert-KubeContext

function Invoke-PlatformScript {
    param([Parameter(Mandatory = $true)][string]$ScriptName)
    $path = Join-Path $PSScriptRoot $ScriptName
    if (-not (Test-Path -LiteralPath $path)) { throw "Script not found: $path" }
    Write-Host ''
    Write-Host "########## $ScriptName ##########"
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $path
    if ($LASTEXITCODE -ne 0) { throw "$ScriptName failed (exit code $LASTEXITCODE)." }
}

Invoke-PlatformScript -ScriptName 'build-images.ps1'
Invoke-PlatformScript -ScriptName 'install-addons.ps1'
Invoke-PlatformScript -ScriptName 'deploy.ps1'

Write-Host ''
Write-Host '=== Ecommerce stack is up ==='
Write-Host 'Start the local entrypoint in another terminal:'
Write-Host "  kubectl -n $($script:Namespace) port-forward svc/$($script:GatewayDataPlaneService) 8080:80"
Write-Host 'Then open:'
Write-Host '  Storefront/API : http://localhost:8080'
Write-Host '  Health         : http://localhost:8080/healthz'
Write-Host '  Metrics        : http://localhost:8080/metrics'
Write-Host 'Next commands:'
Write-Host '  pnpm local:status     # pods, jobs, HPA, Gateway, events, port-forward hint'
Write-Host '  pnpm observe:install  # Prometheus/Grafana stack (separate)'
Write-Host '  pnpm load             # k6 load test that drives the HPAs'
Write-Host '  pnpm local:down       # delete the ecommerce namespace (keeps add-ons)'
Write-Host '  powershell -NoProfile -ExecutionPolicy Bypass -File infra/scripts/down.ps1 -All   # full add-on teardown'
