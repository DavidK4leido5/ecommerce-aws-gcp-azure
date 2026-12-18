<#
.SYNOPSIS
Runs the prepared AWS live test sequence from the repo root: readiness gate, browser acceptance, k6 node-scale load, autoscaling watcher.

.DESCRIPTION
One command for the live test window, so no time is spent writing test commands while AWS is billing:
  1. aws-smoke.mjs --wait <PagesWaitSeconds>   (read-only readiness and acceptance gate; aborts on failure)
  2. aws-browser-check.mjs                     (Playwright live Pages storefront + /ops/ dashboard; aborts on failure)
  3. starts aws-watch.mjs in the background, waits for its BASELINE line
  4. runs k6 node-scale load via infra/load/run.ps1 (products-only, -CheckoutRate 0, -HoldSeconds 360 by default)
  5. waits for the watcher to record scale-in back to baseline (or stop-file), writes evidence under infra/aws/generated/live-test-<timestamp>/

Reads infra/aws/generated/aws-outputs.env and ops-basic-auth.txt automatically; never prints the password.
Requires the stack to be up already (aws-up.sh completed). Does not tear AWS down; run aws-down.sh afterwards.

.PARAMETER PagesWaitSeconds
How long the smoke gate may wait for backend, Prometheus and Pages readiness. Default 480.

.PARAMETER PeakVus
Peak virtual users for the k6 products scenario. Default 160 is a regression load; raise it (for example 240 or 320) for max-throughput and capacity runs.

.PARAMETER ThinkTimeMs
Think time between product requests per VU in ms. Default 50.

.PARAMETER HoldSeconds
Seconds to hold peak VUs. Default 360 (6 minutes) so a new VPS can join while load is active.

.PARAMETER WatchSeconds
Fallback watcher duration in seconds. Default 0 = HoldSeconds + 420. The watcher stops early once a scale-out returns to baseline.

.PARAMETER OutDir
Evidence directory. Default infra/aws/generated/live-test-<timestamp>.

.PARAMETER SkipSmoke
Skip the smoke gate (only if you just ran it manually).

.PARAMETER SkipBrowser
Skip Playwright browser acceptance (not recommended for the first live pass).

.PARAMETER SkipLoad
Stop after the smoke/browser checks; do not start k6 or the watcher.

.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File infra/qa/aws-live-run.ps1
.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File infra/qa/aws-live-run.ps1 -SkipLoad
.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File infra/qa/aws-live-run.ps1 -PeakVus 220 -ThinkTimeMs 30 -HoldSeconds 360
.EXAMPLE
powershell -NoProfile -ExecutionPolicy Bypass -File infra/qa/aws-live-run.ps1 -PeakVus 240 -ThinkTimeMs 30 -HoldSeconds 360
#>[CmdletBinding()]
param(
    [ValidateRange(0, 1800)]
    [int]$PagesWaitSeconds = 480,
    [ValidateRange(1, 5000)]
    [int]$PeakVus = 160,
    [ValidateRange(0, 5000)]
    [int]$ThinkTimeMs = 50,
    [ValidateRange(1, 1800)]
    [int]$HoldSeconds = 360,
    [ValidateRange(0, 3600)]
    [int]$WatchSeconds = 0,
    [string]$OutDir = '',
    [switch]$SkipSmoke,
    [switch]$SkipBrowser,
    [switch]$SkipLoad
)

$ErrorActionPreference = 'Continue'
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
Set-Location -LiteralPath $RepoRoot
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
if ($OutDir) { $runDir = $OutDir } else { $runDir = Join-Path $RepoRoot ("infra\aws\generated\live-test-" + $stamp) }
New-Item -ItemType Directory -Force -Path $runDir | Out-Null
$smokeLog = Join-Path $runDir 'smoke.log'
$browserLog = Join-Path $runDir 'browser.log'

$smokeScript = Join-Path $PSScriptRoot 'aws-smoke.mjs'
$browserScript = Join-Path $PSScriptRoot 'aws-browser-check.mjs'
$watchScript = Join-Path $PSScriptRoot 'aws-watch.mjs'
$loadScript = Join-Path $RepoRoot 'infra\load\run.ps1'
$outputsFile = Join-Path $RepoRoot 'infra\aws\generated\aws-outputs.env'

if ($WatchSeconds -le 0) { $WatchSeconds = $HoldSeconds + 420 }

$apiUrl = ''
if (Test-Path -LiteralPath $outputsFile) {
    # aws-outputs.env is shell-sourceable: lines look like "export API_BASE_URL='https://...'".
    $apiLine = Select-String -Path $outputsFile -Pattern '^\s*(?:export\s+)?API_BASE_URL=' | Select-Object -First 1
    if ($apiLine) {
        $apiUrl = (($apiLine.Line -split '=', 2)[1]).Trim().Trim([char]34).Trim([char]39).TrimEnd('/')
    }
}
if (-not $apiUrl -and $env:API_BASE_URL) { $apiUrl = $env:API_BASE_URL.Trim().TrimEnd('/') }

Write-Host '=============================================================='
Write-Host ' Northstar AWS live test sequence'
Write-Host '=============================================================='
Write-Host (" repo        : " + $RepoRoot)
Write-Host (" evidence dir: " + $runDir)
Write-Host (" api url     : " + $(if ($apiUrl) { $apiUrl } else { '<not found in aws-outputs.env>' }))
Write-Host (" smoke wait  : " + $PagesWaitSeconds + " s; browser skip=" + [bool]$SkipBrowser + "; load skip=" + [bool]$SkipLoad)
if (-not $SkipLoad) {
    Write-Host (" k6          : products, PeakVus=" + $PeakVus + ", ThinkTimeMs=" + $ThinkTimeMs + ", HoldSeconds=" + $HoldSeconds + ", CheckoutRate=0")
    Write-Host (" watcher     : fallback " + $WatchSeconds + " s, stop-on-baseline")
}
Write-Host ''

function Write-ResultLine {
    param([string]$Path, [string]$Line)
    Write-Host $Line
    Add-Content -LiteralPath $Path -Value $Line -Encoding UTF8
}

function Invoke-NodeLogged {
    param(
        [string]$Label,
        [string]$LogPath,
        [string[]]$NodeArgs
    )
    Write-Host ''
    Write-Host ("=== " + $Label + " ===") -ForegroundColor Cyan
    & node @NodeArgs 2>&1 | ForEach-Object {
        $lineText = if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.Exception.Message } else { [string]$_ }
        Write-ResultLine -Path $LogPath -Line $lineText
    }
    return $LASTEXITCODE
}

# ---------- 1. Smoke gate ----------
if (-not $SkipSmoke) {
    $smokeArgs = @($smokeScript, '--wait', [string]$PagesWaitSeconds)
    if ($apiUrl) { $smokeArgs += @('--api-url', $apiUrl) }
    $smokeCode = Invoke-NodeLogged -Label 'smoke gate: aws-smoke.mjs' -LogPath $smokeLog -NodeArgs $smokeArgs
    if ($smokeCode -ne 0) {
        Write-Host ''
        Write-Host ("[FAIL] Smoke gate failed (exit " + $smokeCode + "). Not starting browser checks or load.") -ForegroundColor Red
        Write-Host ("Log: " + $smokeLog)
        Write-Host ("Evidence dir: " + $runDir)
        exit 1
    }
    Write-Host ("[OK] Smoke gate passed. Log: " + $smokeLog) -ForegroundColor Green
} else {
    Write-Host '[SKIP] Smoke gate skipped (-SkipSmoke).'
}

# ---------- 2. Browser acceptance ----------
if (-not $SkipBrowser) {
    if (-not (Test-Path -LiteralPath $browserScript)) {
        Write-Host ("[FAIL] Browser acceptance script not found: " + $browserScript) -ForegroundColor Red
        exit 1
    }
    $browserCode = Invoke-NodeLogged -Label 'browser acceptance: aws-browser-check.mjs' -LogPath $browserLog -NodeArgs @($browserScript)
    if ($browserCode -ne 0) {
        Write-Host ''
        Write-Host ("[FAIL] Browser acceptance failed (exit " + $browserCode + "). Not starting load.") -ForegroundColor Red
        Write-Host ("Log: " + $browserLog)
        Write-Host ("Evidence dir: " + $runDir)
        exit 1
    }
    Write-Host ("[OK] Browser acceptance passed. Log: " + $browserLog) -ForegroundColor Green
} else {
    Write-Host '[SKIP] Browser acceptance skipped (-SkipBrowser).'
}

if ($SkipLoad) {
    Write-Host ''
    Write-Host ("Live checks complete (load skipped). Evidence dir: " + $runDir)
    exit 0
}

if (-not $apiUrl) {
    Write-Host "[FAIL] API_BASE_URL was not found in infra/aws/generated/aws-outputs.env; cannot start k6." -ForegroundColor Red
    Write-Host 'Run aws-up.sh first (it writes aws-outputs.env), or pass -SkipLoad for checks only.'
    exit 1
}

# ---------- 3. Start watcher ----------
Write-Host ''
Write-Host '=== starting autoscaling watcher ===' -ForegroundColor Cyan
$watchLog = Join-Path $runDir 'watch.log'
$watchJson = Join-Path $runDir 'watch.json'
$stopFile = Join-Path $runDir 'watch.stop'
if (Test-Path -LiteralPath $watchLog) { Remove-Item -LiteralPath $watchLog -Force }
if (Test-Path -LiteralPath $stopFile) { Remove-Item -LiteralPath $stopFile -Force }

$watchJob = Start-Job -ScriptBlock {
    param($JobRoot, $JobScript, $JobLog, $JobJson, $JobDuration, $JobStopFile)
    Set-Location -LiteralPath $JobRoot
    & node $JobScript --duration $JobDuration --stop-on-baseline --stop-file $JobStopFile --out $JobJson *> $JobLog
    exit $LASTEXITCODE
} -ArgumentList $RepoRoot, $watchScript, $watchLog, $watchJson, $WatchSeconds, $stopFile

$watchStart = Get-Date
$baselineSeen = $false
$baselineWaitUntil = (Get-Date).AddSeconds(35)
while ((Get-Date) -lt $baselineWaitUntil) {
    if (Test-Path -LiteralPath $watchLog) {
        $watchSnapshot = Get-Content -LiteralPath $watchLog -Raw -ErrorAction SilentlyContinue
        if ($watchSnapshot -match 'BASELINE') { $baselineSeen = $true; break }
    }
    if ($watchJob.State -ne 'Running') { break }
    Start-Sleep -Milliseconds 500
}
if (-not $baselineSeen) {
    Write-Host '[FAIL] Watcher did not print a BASELINE line; not starting k6.' -ForegroundColor Red
    if (Test-Path -LiteralPath $watchLog) { Get-Content -LiteralPath $watchLog | ForEach-Object { Write-Host $_ } }
    Stop-Job -Job $watchJob -ErrorAction SilentlyContinue
    Remove-Job -Job $watchJob -Force -ErrorAction SilentlyContinue
    Write-Host ("Evidence dir: " + $runDir)
    exit 1
}
$baselineLine = (Get-Content -LiteralPath $watchLog | Where-Object { $_ -match 'BASELINE' } | Select-Object -Last 1)
Write-Host $baselineLine
Write-Host ("Watcher running (job " + $watchJob.Id + "); log: " + $watchLog)

# ---------- 4. k6 node-scale load ----------
Write-Host ''
Write-Host '=== k6 node-scale load (read-only products traffic) ===' -ForegroundColor Cyan
$k6Log = Join-Path $runDir 'k6.log'
$k6Started = Get-Date
& powershell -NoProfile -ExecutionPolicy Bypass -File $loadScript -BaseUrl $apiUrl -Mode products -PeakVus $PeakVus -ThinkTimeMs $ThinkTimeMs -HoldSeconds $HoldSeconds -CheckoutRate 0 2>&1 | ForEach-Object {
    $lineText = if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.Exception.Message } else { [string]$_ }
    Write-ResultLine -Path $k6Log -Line $lineText
}
$k6Code = $LASTEXITCODE
$k6Elapsed = [int]((Get-Date) - $k6Started).TotalSeconds
Write-Host ''
if ($k6Code -eq 0) { Write-Host ("[OK] k6 finished in " + $k6Elapsed + " s with all thresholds passed.") -ForegroundColor Green }
elseif ($k6Code -eq 99) { Write-Host ("[WARN] k6 finished in " + $k6Elapsed + " s but one or more thresholds failed (exit 99). Read k6.log together with the watcher timeline.") -ForegroundColor Yellow }
else { Write-Host ("[FAIL] k6 exited " + $k6Code + " after " + $k6Elapsed + " s.") -ForegroundColor Red }

# ---------- 5. Wait for watcher / scale-in ----------
Write-Host ''
Write-Host '=== waiting for watcher (scale-in back to baseline) ===' -ForegroundColor Cyan
Start-Sleep -Seconds 8
$watchText = ''
if (Test-Path -LiteralPath $watchLog) { $watchText = Get-Content -LiteralPath $watchLog -Raw -ErrorAction SilentlyContinue }
# Node scale-out requires a new VPS: NODE +, or pod/HPA counts above 2 (the 3rd/4th replica
# stays Pending while Cluster Autoscaler adds a node). The baseline is HPA min 2: a steady
# HPA 2/2 and PODS 2 mean two pods share the first VPS, which is healthy and adds no node,
# so they are not scale-out. Cluster Autoscaler's TriggeredScaleUp event appears on the
# Pending pod in the events feed the watcher reads (19:05 run: gateway 19:07:06, inventory
# 19:07:24), so EVENT [TriggeredScaleUp] is an earlier scale-out signal. NODE + remains the
# definitive proof that a VPS was added.
$scaleOutSeen = $watchText -match 'NODE \+|EVENT \[TriggeredScaleUp\]|PODS .* -> (?:3|4)|HPA .* -> \d+/[34]'
if (-not $scaleOutSeen) {
    Write-Host '[orchestrator] No node scale-out lines (NODE +, EVENT [TriggeredScaleUp], or pods/HPA above 2) seen in the watcher log; asking watcher to stop after a short settle so teardown is not delayed. HPA 2/2 is the healthy min-2 baseline (two pods share the first VPS); only a 3rd+ replica needs a new VPS. Rerun with a higher -PeakVus (for example 240) to exercise Cluster Autoscaler.'
    Set-Content -LiteralPath $stopFile -Value 'stop' -Encoding ASCII
    $null = Wait-Job -Job $watchJob -Timeout 45
} else {
    Write-Host ('[orchestrator] Scale-out lines seen; waiting up to ' + $WatchSeconds + ' s for HPA/CA to return to baseline (watcher stops early on baseline).')
    $null = Wait-Job -Job $watchJob -Timeout ($WatchSeconds + 45)
}
if ($watchJob.State -eq 'Running') {
    Write-Host '[orchestrator] Watcher still running at timeout; requesting stop.'
    Set-Content -LiteralPath $stopFile -Value 'stop' -Encoding ASCII
    $null = Wait-Job -Job $watchJob -Timeout 30
}
$watchStoppedHard = $false
if ($watchJob.State -eq 'Running') {
    Write-Host '[WARN] Watcher did not stop in time; stopping job. Evidence JSON may be incomplete.' -ForegroundColor Yellow
    Stop-Job -Job $watchJob -ErrorAction SilentlyContinue
    $watchStoppedHard = $true
}
$watchState = $watchJob.State.ToString()
Remove-Job -Job $watchJob -Force -ErrorAction SilentlyContinue

if (Test-Path -LiteralPath $watchLog) {
    Write-Host ''
    Write-Host '--- watcher log ---'
    Get-Content -LiteralPath $watchLog | ForEach-Object { Write-Host $_ }
    Write-Host '--- end watcher log ---'
}

$watchSummaryOk = $false
if (Test-Path -LiteralPath $watchJson) {
    try {
        $evidence = Get-Content -LiteralPath $watchJson -Raw | ConvertFrom-Json
        $changes = @($evidence.timeline | Where-Object { $_.message -notmatch '^BASELINE' })
        $nodeAdded = @($changes | Where-Object { $_.message -match '^NODE \+' }).Count
        $nodeRemoved = @($changes | Where-Object { $_.message -match '^NODE -' }).Count
        $triggered = @($changes | Where-Object { $_.message -match '^EVENT \[TriggeredScaleUp\]' }).Count
        Write-Host ''
        Write-Host ("Watcher evidence: " + $watchJson)
        Write-Host ("  timeline changes: " + $changes.Count + " (NODE +: " + $nodeAdded + ", NODE -: " + $nodeRemoved + ", TriggeredScaleUp: " + $triggered + "), snapshots: " + @($evidence.snapshots).Count)
        if ($nodeAdded -eq 0) {
            if ($triggered -gt 0) {
                Write-Host '  [WARN] TriggeredScaleUp was recorded, but no NODE + appeared in this watcher window: Cluster Autoscaler requested a new VPS; it may still be joining. Check the tail of watch.log, CAPI MachineDeployments and Cluster Autoscaler logs.' -ForegroundColor Yellow
            } else {
                Write-Host '  [WARN] No NODE + recorded: replicas may have stayed at the 2-replica baseline (two pods share the first VPS, which is healthy, not a node scale-out). To exercise Cluster Autoscaler, rerun with a higher -PeakVus (for example 240) or lower -ThinkTimeMs.' -ForegroundColor Yellow
            }
        }
        $finalNodeText = ($evidence.final.nodeCounts.PSObject.Properties | ForEach-Object { $_.Name + '=' + $_.Value }) -join ', '
        $finalPodText = ($evidence.final.podCounts.PSObject.Properties | ForEach-Object { $_.Name + '=' + $_.Value }) -join ', '
        Write-Host ("  final nodes: " + $finalNodeText + "; final app pods: " + $finalPodText)
        if ($watchState -eq 'Completed' -and -not $watchStoppedHard) { $watchSummaryOk = $true }
    } catch {
        Write-Host ("[WARN] Could not parse watcher evidence: " + $_.Exception.Message) -ForegroundColor Yellow
    }
} else {
    Write-Host ("[WARN] Watcher evidence file missing: " + $watchJson) -ForegroundColor Yellow
}

Write-Host ''
Write-Host '=============================================================='
Write-Host ' Live test sequence summary'
Write-Host '=============================================================='
Write-Host (" evidence dir: " + $runDir)
if (Test-Path -LiteralPath $smokeLog) { Write-Host (" smoke log   : " + $smokeLog) }
if (Test-Path -LiteralPath $browserLog) { Write-Host (" browser log : " + $browserLog) }
Write-Host (" k6 log      : " + $k6Log + " (exit " + $k6Code + ")")
Write-Host (" watcher     : " + $watchLog + " (job " + $watchState + "; evidence ok=" + $watchSummaryOk + ")")
if ($watchJson) { Write-Host (" evidence    : " + $watchJson) }

if ($k6Code -ne 0) {
    Write-Host ''
    Write-Host 'Next: read k6.log and watch.log, decide whether to tune PeakVus/ThinkTimeMs/requests, then rerun or tear down.' -ForegroundColor Yellow
    exit $k6Code
}
if (-not $watchSummaryOk) {
    Write-Host ''
    Write-Host '[WARN] k6 passed but the watcher did not finish cleanly; inspect watch.log and watch.json before trusting the scale-out evidence.' -ForegroundColor Yellow
    exit 1
}
Write-Host ''
Write-Host 'Live test sequence completed. Review the watcher timeline (TriggeredScaleUp, NODE +, PODS, HPA, NODE -) and k6 summary (post-fix: expect 0 502s), then tear down with aws-down.sh --yes.' -ForegroundColor Green
exit 0
