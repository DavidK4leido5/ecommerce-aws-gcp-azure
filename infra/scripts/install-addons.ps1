<#
.SYNOPSIS
Installs the local Kubernetes add-ons for the ecommerce showcase on Docker Desktop:
Gateway API CRDs, NGINX Gateway Fabric (NGF), and metrics-server.

.DESCRIPTION
Idempotent; safe to re-run. Requires the kubectl context 'docker-desktop' and network
access to download Gateway API CRDs and Helm charts/images. Never switches contexts.
Does not install or touch the monitoring stack (owned by infra/observability).
#>
[CmdletBinding()]
param()

. (Join-Path $PSScriptRoot 'common.ps1')
Set-Location -LiteralPath $script:RepoRoot

# Pinned versions: NGF 2.9.2 requires Gateway API 1.7.0 and Kubernetes >= 1.32.
$gatewayApiVersion = '1.7.0'
$ngfChartVersion = '2.9.2'
$ngfNamespace = 'nginx-gateway'
$ngfRelease = 'ngf'
$ngfControllerName = 'gateway.nginx.org/nginx-gateway-controller'
$metricsServerChartVersion = '3.14.0'
$metricsServerNamespace = 'kube-system'

Assert-Command -Name 'kubectl'
Assert-Command -Name 'helm'
Assert-KubeContext

Write-Host "=== [1/4] Gateway API CRDs v$gatewayApiVersion ==="
$crdUrl = "https://github.com/kubernetes-sigs/gateway-api/releases/download/v$gatewayApiVersion/standard-install.yaml"
Invoke-Kubectl -Arguments @('apply', '-f', $crdUrl) -ErrorMessage "Failed to apply Gateway API CRDs from $crdUrl."

$requiredCrds = @(
    'gatewayclasses.gateway.networking.k8s.io',
    'gateways.gateway.networking.k8s.io',
    'httproutes.gateway.networking.k8s.io',
    'grpcroutes.gateway.networking.k8s.io',
    'referencegrants.gateway.networking.k8s.io'
)
foreach ($crd in $requiredCrds) {
    Invoke-Kubectl -Arguments @('wait', '--for=condition=Established', '--timeout=120s', "crd/$crd") -ErrorMessage "Gateway API CRD '$crd' was not established within 120s."
}
Write-Host "Gateway API CRDs established: $($requiredCrds -join ', ')"

Write-Host "=== [2/4] NGINX Gateway Fabric chart $ngfChartVersion (namespace $ngfNamespace) ==="
# nginx.service.type=ClusterIP avoids a LoadBalancer that would stay pending on Docker Desktop.
# The data plane is reached locally via kubectl port-forward (see deploy.ps1 / status.ps1).
Invoke-Helm -Arguments @(
    'upgrade', '--install', $ngfRelease,
    'oci://ghcr.io/nginx/charts/nginx-gateway-fabric',
    '--version', $ngfChartVersion,
    '--namespace', $ngfNamespace,
    '--create-namespace',
    '--set', 'nginx.service.type=ClusterIP',
    '--set', 'nginxGateway.productTelemetry.enable=false',
    '--wait',
    '--timeout', '5m'
) -ErrorMessage 'NGINX Gateway Fabric installation failed.'

Invoke-Kubectl -Arguments @('-n', $ngfNamespace, 'wait', '--for=condition=Available', '--timeout=180s', 'deploy', '-l', "app.kubernetes.io/instance=$ngfRelease") -ErrorMessage 'NGINX Gateway Fabric control plane did not become available within 180s.'
$ngfDeployments = "$(& kubectl -n $ngfNamespace get deploy -l "app.kubernetes.io/instance=$ngfRelease" -o jsonpath='{.items[*].metadata.name}')".Trim()
Write-Host "NGF control plane ready: deployment $ngfDeployments in namespace $ngfNamespace."

Invoke-Kubectl -Arguments @('wait', '--for=condition=Accepted', '--timeout=120s', "gatewayclass/$($script:GatewayClassName)") -ErrorMessage "GatewayClass '$($script:GatewayClassName)' was not Accepted within 120s."
$controllerName = "$(& kubectl get gatewayclass $($script:GatewayClassName) -o jsonpath='{.spec.controllerName}')".Trim()
if ($controllerName -ne $ngfControllerName) {
    throw "GatewayClass '$($script:GatewayClassName)' has controller '$controllerName', expected '$ngfControllerName'."
}
Write-Host "GatewayClass '$($script:GatewayClassName)' accepted (controller $controllerName)."

# NGF only creates its data-plane Deployment/Service once a Gateway exists. Verify when one is present.
$nsName = "$(& kubectl get namespace $($script:Namespace) --ignore-not-found -o name)".Trim()
if ($nsName) {
    $gatewayNames = "$(& kubectl -n $($script:Namespace) get gateway --ignore-not-found -o jsonpath='{.items[*].metadata.name}')".Trim()
    if ($gatewayNames) {
        foreach ($gateway in ($gatewayNames -split '\s+')) {
            $dataPlaneName = "$gateway-nginx"
            Write-Host "Waiting for NGF data plane '$dataPlaneName' (Gateway '$gateway', namespace $($script:Namespace))..."
            $deadline = (Get-Date).AddSeconds(180)
            while ((Get-Date) -lt $deadline) {
                $existing = "$(& kubectl -n $($script:Namespace) get deployment $dataPlaneName --ignore-not-found -o name)".Trim()
                if ($existing) { break }
                Start-Sleep -Seconds 3
            }
            Invoke-Kubectl -Arguments @('-n', $script:Namespace, 'rollout', 'status', "deployment/$dataPlaneName", '--timeout=180s') -ErrorMessage "NGF data plane deployment '$dataPlaneName' was not created/ready within 180s."
            Invoke-Kubectl -Arguments @('-n', $script:Namespace, 'get', 'service', $dataPlaneName, '-o', 'wide') -ErrorMessage "NGF data plane service '$dataPlaneName' was not found in namespace $($script:Namespace)."
        }
    } else {
        Write-Host "No Gateway exists in namespace '$($script:Namespace)' yet; NGF creates '<gateway>-nginx' data-plane service when deploy.ps1 applies the Gateway."
    }
} else {
    Write-Host "Namespace '$($script:Namespace)' does not exist yet; NGF data-plane verification runs once deploy.ps1 applies the app manifests."
}

Write-Host "=== [3/4] metrics-server chart $metricsServerChartVersion (namespace $metricsServerNamespace) ==="
Invoke-Helm -Arguments @('repo', 'add', 'metrics-server', 'https://kubernetes-sigs.github.io/metrics-server/', '--force-update') -ErrorMessage 'Failed to add the metrics-server Helm repository.'
Invoke-Helm -Arguments @('repo', 'update', 'metrics-server') -ErrorMessage 'Failed to update the metrics-server Helm repository.'
# Docker Desktop kubelets serve self-signed certificates, so metrics-server needs --kubelet-insecure-tls.
Invoke-Helm -Arguments @(
    'upgrade', '--install', 'metrics-server',
    'metrics-server/metrics-server',
    '--version', $metricsServerChartVersion,
    '--namespace', $metricsServerNamespace,
    '--set', 'args={--kubelet-insecure-tls}',
    '--wait',
    '--timeout', '5m'
) -ErrorMessage 'metrics-server installation failed.'

Write-Host 'Waiting for metrics-server to serve kubectl top nodes...'
$deadline = (Get-Date).AddSeconds(180)
$metricsReady = $false
while ((Get-Date) -lt $deadline) {
    $previousEap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $null = & kubectl top nodes 2>$null
        $metricsReady = ($LASTEXITCODE -eq 0)
    } finally {
        $ErrorActionPreference = $previousEap
    }
    if ($metricsReady) { break }
    Start-Sleep -Seconds 5
}
if (-not $metricsReady) {
    throw 'metrics-server did not return node metrics within 180s. Inspect pods in namespace kube-system.'
}
Invoke-Kubectl -Arguments @('get', 'apiservice', 'v1beta1.metrics.k8s.io')
Write-Host 'kubectl top nodes:'
Invoke-Kubectl -Arguments @('top', 'nodes')

Write-Host '=== [4/4] Add-ons ready ==='
Write-Host "  Gateway API CRDs : v$gatewayApiVersion"
Write-Host "  NGINX Gateway Fabric: chart $ngfChartVersion, namespace $ngfNamespace, GatewayClass '$($script:GatewayClassName)'"
Write-Host "  metrics-server   : chart $metricsServerChartVersion, namespace $metricsServerNamespace, --kubelet-insecure-tls"
Write-Host "  Data plane svc   : $($script:GatewayDataPlaneService) (namespace $($script:Namespace)) once the Gateway is applied"
Write-Host "  Local entrypoint : kubectl -n $($script:Namespace) port-forward svc/$($script:GatewayDataPlaneService) 8080:80  ->  http://localhost:8080"
