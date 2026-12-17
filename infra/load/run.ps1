<#
.SYNOPSIS
Runs the k6 load test against the ecommerce gateway (default http://localhost:8080).

.DESCRIPTION
Resolves k6 from PATH or .tools\k6.exe, sets the BASE_URL/MODE/... environment expected by
k6-checkout.js, prints the target base URL and runs k6. Wired as `pnpm load` at the repo root.

Prerequisites: the stack is deployed and the NGF data-plane port-forward is running:
  kubectl -n ecommerce port-forward svc/ecommerce-gateway-nginx 8080:80

.PARAMETER BaseUrl
Gateway base URL. Default: http://localhost:8080.

.PARAMETER Mode
load (default: products ramp + low-rate checkout), products (products only), checkout (checkout only), smoke (1 VU health + products + 1 checkout).

.PARAMETER CheckoutRate
Checkout requests per second. Omit for the script default (0.1/s in load mode, 0.5/s in checkout mode). Use 0 to disable checkout in load mode.

.PARAMETER PeakVus
Peak virtual users for the products scenario. Default: 80.

.PARAMETER ThinkTimeMs
    Pause between products requests per VU, in milliseconds. Default: 100.

.PARAMETER HoldSeconds
Seconds to hold peak VUs in the products scenario. Default: 75. For the AWS node-scale run use 360 so the new VPS can launch and join while load is still at peak.

.PARAMETER CheckoutProductId
Product id bought by the checkout scenario. Default: Braided USB-C Cable (11111111-1111-4111-8111-111111111110, initial stock 60).

.PARAMETER K6Args
Extra arguments passed to `k6 run` before the script (for example -K6Args @('--no-color', '-e', 'FOO=bar')).

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File infra/load/run.ps1
.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File infra/load/run.ps1 -PeakVus 100 -CheckoutRate 0
.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File infra/load/run.ps1 -Mode smoke -BaseUrl http://localhost:8080
.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File infra/load/run.ps1 -BaseUrl https://api.example.sslip.io -Mode products -PeakVus 160 -ThinkTimeMs 50 -HoldSeconds 360 -CheckoutRate 0
#>[CmdletBinding()]
param(
    [string]$BaseUrl = 'http://localhost:8080',
    [ValidateSet('load', 'products', 'checkout', 'smoke')]
    [string]$Mode = 'load',
    [double]$CheckoutRate = -1,
    [ValidateRange(0, 10000)]
    [int]$PeakVus = 0,
    [ValidateRange(-1, 60000)]
    [int]$ThinkTimeMs = -1,
    [ValidateRange(-1, 1800)]
    [int]$HoldSeconds = -1,
    [string]$CheckoutProductId = '',
    [string[]]$K6Args = @()
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$ScriptPath = Join-Path $PSScriptRoot 'k6-checkout.js'

try {
    if (-not (Test-Path -LiteralPath $ScriptPath)) { throw "Load script not found: $ScriptPath" }

    $k6Command = Get-Command -Name 'k6' -ErrorAction SilentlyContinue
    if ($k6Command) {
        $k6Path = $k6Command.Source
    } else {
        $k6Path = Join-Path $RepoRoot '.tools\k6.exe'
        if (-not (Test-Path -LiteralPath $k6Path)) {
            throw "k6 was not found on PATH or at '$k6Path'. Expected k6 at .tools\k6.exe."
        }
    }

    $BaseUrl = $BaseUrl.Trim().TrimEnd('/')
    if (-not $BaseUrl) { throw 'BaseUrl must not be empty.' }

    $env:BASE_URL = $BaseUrl
    $env:MODE = $Mode
    if ($CheckoutRate -ge 0) { $env:CHECKOUT_RATE = [string]$CheckoutRate }
    if ($PeakVus -gt 0) { $env:PEAK_VUS = [string]$PeakVus }
    if ($ThinkTimeMs -ge 0) { $env:THINK_TIME_MS = [string]$ThinkTimeMs }
    if ($HoldSeconds -ge 0) { $env:HOLD_SECONDS = [string]$HoldSeconds }
    if ($CheckoutProductId) { $env:CHECKOUT_PRODUCT_ID = $CheckoutProductId }

    Write-Host '=== Ecommerce k6 load test ==='
    Write-Host "  Base URL : $BaseUrl"
    Write-Host "  Mode     : $Mode"
    $effectiveHold = if ($HoldSeconds -ge 0) { $HoldSeconds } else { 75 }
    Write-Host "  Hold     : $effectiveHold s (products peak hold)"
    Write-Host "  Script   : $ScriptPath"
    Write-Host "  k6       : $k6Path"
    if ($K6Args.Count -gt 0) { Write-Host "  k6 args  : $($K6Args -join ' ')" }
    if ($BaseUrl -match '^https?://(localhost|127\.0\.0\.1)(:|/|$)') {
        Write-Host '  Gateway port-forward (if not already running):'
        Write-Host '    kubectl -n ecommerce port-forward svc/ecommerce-gateway-nginx 8080:80'
    }
    Write-Host ''

    $k6RunArgs = @('run') + $K6Args + @($ScriptPath)
    & $k6Path @k6RunArgs
    $exitCode = $LASTEXITCODE
    Write-Host ''
    if ($exitCode -eq 0) {
        Write-Host 'k6 completed: all thresholds passed.' -ForegroundColor Green
    } elseif ($exitCode -eq 99) {
        Write-Host 'k6 completed but one or more thresholds failed (exit 99). Check the summary above; the gateway may be overloaded or unhealthy.' -ForegroundColor Yellow
    } else {
        Write-Host "k6 failed (exit $exitCode). Is the stack deployed and ${BaseUrl}/healthz reachable? (Local runs need the NGF port-forward; AWS runs need the public HTTPS API.)" -ForegroundColor Yellow
    }
    exit $exitCode
} catch {
    Write-Host "ERROR: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
