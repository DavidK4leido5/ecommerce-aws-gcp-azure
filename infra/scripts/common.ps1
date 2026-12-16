# Shared helpers and constants for the local platform scripts (Windows PowerShell 5.1).
# Dot-source this file from scripts in this directory: . (Join-Path $PSScriptRoot 'common.ps1')
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$script:RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$script:ToolsDir = Join-Path $script:RepoRoot '.tools'
$script:LocalOverlayPath = Join-Path $script:RepoRoot 'infra\k8s\overlays\local'
$script:KubeContext = 'docker-desktop'
$script:Namespace = 'ecommerce'
$script:GatewayName = 'ecommerce-gateway'
$script:GatewayClassName = 'nginx'
$script:GatewayDataPlaneService = "$($script:GatewayName)-nginx"
$script:AppServices = @('gateway', 'inventory', 'payments')
$script:MigrationJobs = @('migrate-gateway', 'migrate-inventory', 'migrate-payments')

# .tools contains helm.exe and k6.exe, which are not on PATH by default.
$env:PATH = "$($script:ToolsDir);$env:PATH"

function Assert-Command {
    param([Parameter(Mandatory = $true)][string]$Name)
    if (-not (Get-Command -Name $Name -ErrorAction SilentlyContinue)) {
        throw "Required command '$Name' was not found on PATH."
    }
}

function Assert-KubeContext {
    $context = (& kubectl config current-context)
    if ($LASTEXITCODE -ne 0) {
        throw 'Unable to read the kubectl current context. Is kubectl configured?'
    }
    $context = "$context".Trim()
    if ($context -ne $script:KubeContext) {
        throw "kubectl context is '$context', but this project expects '$($script:KubeContext)'. Select that context first; these scripts never switch contexts."
    }
}

function Invoke-Kubectl {
    param(
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [string]$ErrorMessage = ''
    )
    & kubectl @Arguments
    if ($LASTEXITCODE -ne 0) {
        if (-not $ErrorMessage) { $ErrorMessage = "kubectl $($Arguments -join ' ') failed (exit code $LASTEXITCODE)." }
        throw $ErrorMessage
    }
}

function Invoke-Helm {
    param(
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [string]$ErrorMessage = ''
    )
    Assert-Command -Name 'helm'
    & helm @Arguments
    if ($LASTEXITCODE -ne 0) {
        if (-not $ErrorMessage) { $ErrorMessage = "helm $($Arguments -join ' ') failed (exit code $LASTEXITCODE)." }
        throw $ErrorMessage
    }
}

function Wait-ForDeployment {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [string]$Namespace = $script:Namespace,
        [int]$TimeoutSeconds = 180
    )
    Invoke-Kubectl -Arguments @('-n', $Namespace, 'rollout', 'status', "deployment/$Name", "--timeout=$($TimeoutSeconds)s") -ErrorMessage "Deployment '$Namespace/$Name' did not become ready within ${TimeoutSeconds}s."
}

function Show-LocalDiagnostics {
    param([string]$Namespace = $script:Namespace)
    $nsExists = "$(& kubectl get namespace $Namespace --ignore-not-found -o name)".Trim()
    if (-not $nsExists) { return }
    Write-Host "--- pods in namespace $Namespace ---"
    & kubectl -n $Namespace get pods -o wide
    Write-Host '--- recent events ---'
    & kubectl -n $Namespace get events --sort-by=.lastTimestamp
    Write-Host '--- logs (last 40 lines per container, resources labeled app.kubernetes.io/part-of=ecommerce) ---'
    & kubectl -n $Namespace logs -l 'app.kubernetes.io/part-of=ecommerce' --all-containers=true --tail=40 --prefix=true
}
