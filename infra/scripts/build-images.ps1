<#
.SYNOPSIS
Builds the three local service images from infra/docker/Dockerfile.service.

.DESCRIPTION
Build context is the repository root. Produces:
  ecommerce-gateway:local, ecommerce-inventory:local, ecommerce-payments:local
Fails with a clear error if the Docker daemon is unreachable or a build fails.
#>
[CmdletBinding()]
param(
    [ValidateSet('ecommerce-gateway', 'ecommerce-inventory', 'ecommerce-payments')]
    [string[]]$Services = @('ecommerce-gateway', 'ecommerce-inventory', 'ecommerce-payments')
)

. (Join-Path $PSScriptRoot 'common.ps1')
Set-Location -LiteralPath $script:RepoRoot

Assert-Command -Name 'docker'
$dockerfile = Join-Path $script:RepoRoot 'infra\docker\Dockerfile.service'
if (-not (Test-Path -LiteralPath $dockerfile)) { throw "Dockerfile not found: $dockerfile" }

# Fail fast when Docker Desktop is not running.
$null = & docker info --format '{{.ServerVersion}}'
if ($LASTEXITCODE -ne 0) { throw 'Docker daemon is not reachable. Start Docker Desktop and retry.' }

$built = @()
foreach ($service in $Services) {
    $tag = "$service`:local"
    Write-Host "=== Building $tag (SERVICE=$service) ==="
    & docker build -f $dockerfile --build-arg "SERVICE=$service" -t $tag .
    if ($LASTEXITCODE -ne 0) { throw "docker build failed for $tag (exit code $LASTEXITCODE)." }
    $built += $tag
}

Write-Host '=== Built images ==='
foreach ($tag in $built) {
    & docker image inspect --format '{{.RepoTags}}  {{.Id}}  {{.Size}}' $tag
    if ($LASTEXITCODE -ne 0) { throw "Image '$tag' was not found after build." }
}
