# Workload-cluster add-ons (AWS)

Installed by `infra/aws/scripts/install-addons.sh` on the **workload** cluster unless noted.
The full run order and design rationale live in `infra/aws/capi/README.md`.

| Add-on | Version | How it is installed |
| --- | --- | --- |
| AWS Cloud Controller Manager (CCM) | v1.35.3 | Not here: embedded as a `ClusterResourceSet` (`crs-ccm`) + ConfigMap in `infra/aws/capi/templates/cluster.yaml.tpl`. Required for Node providerID / uninitialized taint (see README). |
| Calico CNI | v3.33.1 | Downloaded from the pinned Calico release at install time (sha256 checked), applied with `kubectl apply`. Default pod CIDR 192.168.0.0/16 matches `Cluster.spec.clusterNetwork`. |
| Gateway API CRDs | v1.7.0 | Downloaded from the pinned Gateway API release (sha256 checked), `standard-install.yaml`, applied before NGF. |
| NGINX Gateway Fabric | chart 2.9.2 | `helm upgrade --install ngf oci://ghcr.io/nginx/charts/nginx-gateway-fabric --version 2.9.2 -n nginx-gateway --create-namespace -f infra/aws/addons/ngf-values.yaml` against the workload kubeconfig. Controller, data plane and cert-generator are pinned to `ecommerce.microservice=platform` (the `platform-md` node, `t3.small`). |
| metrics-server | chart 3.14.0 | Helm chart in `kube-system` with `infra/aws/addons/metrics-server-values.yaml` (`args: [--kubelet-insecure-tls]`; kubeadm kubelet serving certs are self-signed). Exposes `metrics.k8s.io` for HPAs and `kubectl top`; pinned to `ecommerce.microservice=platform`. |
| CoreDNS | kubeadm default | Created by kubeadm without a nodeSelector. `install-addons.sh` patches Deployment `kube-system/coredns` to `ecommerce.microservice=platform` and waits for its rollout, so DNS runs on the `t3.small` platform node instead of a service micro VPS. |
| Prometheus | v3.17.0 | Applied by `install-addons.sh` from `infra/aws/addons/prometheus.yaml` (namespace `observability`, step 6 after metrics-server). Single pod pinned to `ecommerce.microservice=platform`; scrapes app pods' `/metrics` every 15s; 6 h / 350 MB retention in an `emptyDir`; Service `prometheus.observability.svc.cluster.local:9090`. No Grafana/Loki on AWS. |
| Cluster Autoscaler | v1.35.3 | Installed **by default** by `install-addons.sh` -> `install-cluster-autoscaler.sh` (opt out with `--without-cluster-autoscaler`). Open-source `kubernetes/autoscaler` (Apache-2.0) running on the **manager** cluster (namespace `cluster-autoscaler`) with the CAPI cloud provider; scales MachineDeployments in `capi` so CAPA adds/removes EC2 workers. |

## NGF NodePort pinning (`ngf-values.yaml`)

The base manifests define Gateway `ecommerce-gateway` (GatewayClass `nginx`, HTTP listener
:80) in namespace `ecommerce`. NGF creates data-plane Deployment/Service
`ecommerce-gateway-nginx` for that Gateway. We pin:

* `nginx.service.type=NodePort`
* `nginx.service.nodePorts: [{port: 30080, listenerPort: 80}]` - the NGF chart maps
  `listenerPort` (Gateway listener port 80) to the Service NodePort `port` (30080).
* `nginx.service.externalTrafficPolicy=Cluster` - the chart default is `Local`, which
  would drop traffic on any node that does not host the NGF pod. `Cluster` lets the
  manager HAProxy health-check and route to every workload node's `:30080`.
* `nginxGateway.nodeSelector`, `nginx.pod.nodeSelector` (rendered into the NginxProxy
  data-plane pod spec) and `certGenerator.nodeSelector` all select
  `ecommerce.microservice: platform`, so these shared add-on pods run on `platform-md`
  (`t3.small`, 2 vCPU / 2 GiB). `install-addons.sh` also pins CoreDNS there and applies
  the lightweight Prometheus (also pinned to `platform`). The three service micro VPS
  pools stay dedicated to their microservice's app pods (gateway/inventory/payments, up to two per VPS).
  Calico and kube-proxy remain DaemonSets on every node; AWS CCM runs on the control
  plane. Platform is sized `t3.small` because NGF carries all inbound API traffic and
  shares the node with CoreDNS, metrics-server, Prometheus and the NGF controller; 1 GiB
  was judged too tight. Watch its memory during the first live load test.

## Lightweight Prometheus (`prometheus.yaml`)

AWS observability uses the lightweight Option B design: no extra EC2, no Loki, no Grafana.

The manifest creates namespace `observability`, ServiceAccount/ClusterRole/Binding
`prometheus` (read-only pods/services/endpoints/nodes), ConfigMap `prometheus`,
Deployment `prometheus` and Service `prometheus:9090`. Prometheus runs on `platform-md`
via `nodeSelector: ecommerce.microservice: platform` with requests `50m`/`128Mi` and
limits `300m`/`384Mi`, `--storage.tsdb.retention.time=6h` and
`--storage.tsdb.retention.size=350MB`, and an `emptyDir` capped at 512Mi.

Scrape config uses Kubernetes pod discovery, keeping only namespace `ecommerce` pods
with label `metrics=enabled` and container port name `http`; relabeling adds `namespace`,
`pod`, `service` (from `app.kubernetes.io/name`), `container` and `job` labels. The
service `metrics-server` supplies live CPU/memory to the gateway's `/api/ops/overview`;
Prometheus supplies the app request/error/latency series for `/api/ops/metrics`.

The gateway gets `PROMETHEUS_URL=http://prometheus.observability.svc.cluster.local:9090`
from the AWS overlay. Editing the ConfigMap later needs a Prometheus restart or
`POST /-/reload` (`--web.enable-lifecycle` is set). No node-exporter, kube-state-metrics,
kubelet/cAdvisor scraping, recording rules or alerting are included. Not yet
live-verified: the pod scheduling on the platform node, scrape discovery and memory
behavior under load.

The API is **self-hosted HTTPS directly on the manager** (no CDN):

* Manager HAProxy `:443` terminates TLS with a Let's Encrypt certificate for
  `API_HOSTNAME` (default `api.<eip-with-dashes>.sslip.io`, `API_BASE_URL=https://<API_HOSTNAME>`)
  and proxies HTTP to all workload Machines' InternalIP:30080. NGF keeps its HTTP :80
  listener behind HAProxy; no TLS listener or certificate is configured on the Gateway.
* Manager HAProxy `:80` serves ACME HTTP-01 challenges from `/var/www/certbot` and
  returns a `301` redirect to `https://<API_HOSTNAME><request-uri>` for everything else;
  it no longer proxies to NGF. Health checks must use HTTPS
  (`https://$API_HOSTNAME/healthz`), not `:80`.
* The Gateway/HTTPRoute base manifests match any hostname, so `API_HOSTNAME` works without
  Gateway changes. CORS is unchanged: the gateway allows `GITHUB_PAGES_ORIGIN` via
  `CORS_ORIGINS`.
* Certificate issuance/renewal is owned by the manager cloud-init (certbot webroot +
  deploy hook writing `/etc/haproxy/certs/api.pem`, `certbot.timer`); see
  `infra/aws/capi/README.md` for troubleshooting and preflight checks.

## Cluster Autoscaler notes (`cluster-autoscaler.yaml`)

* Runs in the **manager** K3s cluster, namespace `cluster-autoscaler`, because it needs
  the CAPI objects (MachineDeployments in `capi`). `install-cluster-autoscaler.sh`
  creates Secret `cluster-autoscaler/workload-kubeconfig` from
  `infra/aws/generated/ecommerce-workload.kubeconfig`; the Deployment mounts it at
  `/mnt/workload-kubeconfig` for `--kubeconfig`.
* Flags: `--cloud-provider=clusterapi`, `--kubeconfig=/mnt/workload-kubeconfig`,
  `--clusterapi-cloud-config-authoritative` (use in-cluster SA for the management
  cluster), `--node-group-auto-discovery=clusterapi:namespace=capi,clusterName=ecommerce-workload`,
  `--leader-elect=false`, `--v=2`.
* Fast demo scale-down: `--scale-down-delay-after-add=2m`, `--scale-down-unneeded-time=2m`,
  `--scale-down-unready-time=2m`, `--skip-nodes-with-local-storage=false` (upstream
  defaults are 10-20 minutes; production clusters usually keep them longer).
* Open source, not an AWS-managed service: image
  `registry.k8s.io/autoscaling/cluster-autoscaler:v1.35.3` from `kubernetes/autoscaler`
  (Apache-2.0). It calls the self-hosted CAPI/CAPA controllers, which call EC2 APIs to
  create/terminate the worker instances.
* RBAC: ClusterRole `cluster-autoscaler-management` grants read on CAPI objects,
  update/patch on MachineDeployments and their scale subresource, and read-only
  `get`/`list`/`watch` on CAPA's `infrastructure.cluster.x-k8s.io` objects
  (`awsmachines`, `awsmachinetemplates`, `awsclusters`). The infrastructure rule is
  required: the clusterapi provider watches each MachineDeployment's
  `AWSMachineTemplate` while building its scale-up template node. Without it the
  autoscaler logs `Failed to watch ... awsmachinetemplates ... is forbidden` and never
  adds a VPS, leaving the second HPA replica Pending on the first node. The workload
  kubeconfig is the admin kubeconfig from `clusterctl get kubeconfig`, so no extra
  workload RBAC is needed.
  **Known live issue fixed:** on the first live run with the earlier manifest, this rule
  was missing and Cluster Autoscaler never provisioned a node while gateway and inventory
  pods stayed Pending. Apply the current manifest and restart the deployment
  (`kubectl apply -f infra/aws/addons/cluster-autoscaler.yaml` on the manager, then
  `kubectl -n cluster-autoscaler rollout restart deploy/cluster-autoscaler`) after
  pulling this fix; a fresh `aws-up.sh` gets it automatically.
* Node-group bounds come from annotations already present on the MachineDeployments in
  `infra/aws/capi/templates/cluster.yaml.tpl`:
  `cluster.x-k8s.io/cluster-api-autoscaler-node-group-min-size` / `-max-size`
  (gateway-md 1-2, inventory-md 1-2, payments-md 1-2, platform-md 1-1).
* Each MachineDeployment also carries
  `capacity.cluster-autoscaler.kubernetes.io/{cpu,memory,labels}` annotations
  (`1750m`, `768Mi` for service pools; `1750m`, `1600Mi` for `platform-md`;
  `ecommerce.microservice=<pool>`). The CAPI provider builds its scale-up template node
  from these annotations and existing node labels. The labels annotation is required for
  nodeSelector matching: standard node labels extracted by the provider do not include
  `ecommerce.microservice`, so without it a Pending gateway/inventory/payments pod would
  not select any pool to grow.
* **Up to two app pods per VPS:** the AWS overlay
  (`infra/k8s/overlays/aws/kustomization.yaml`) removes required anti-affinity and sets
  each gateway/inventory/payments pod to request `750m` CPU (limit `1500m`). A 2 vCPU
  `t3.micro` has 2000m allocatable; minus Calico's 250m DaemonSet request, 1750m remains
  for app pods: 2 x 750m = 1500m fits, while a 3rd 750m pod does not (2250m + 250m >
  2000m). CPU requests alone therefore cap each VPS at two app pods of its pool. Rolling
  updates use `maxSurge: 0, maxUnavailable: 1`: with two pods on a single-node pool,
  maxSurge 1 would create a 3rd Pending pod and trigger CA during a normal rollout.
* **HPAs:** the overlay raises gateway/inventory/payments CPU requests to `750m` and
  limits to `1500m` (up to two app pods per 2 vCPU `t3.micro` VPS); all three HPAs
  (`gateway-hpa`, `inventory-hpa`, `payments-hpa`) use `minReplicas: 2`, `maxReplicas: 4`
  and a 60% CPU target. Payments is no longer fixed at 1 on AWS. Baseline is 2 pods per
  service packed onto the first VPS (2 x 750m = 1500m of 1750m usable), so baseline adds
  no node and no EC2 cost. If per-pod CPU stays above 450m, HPA asks for a 3rd replica
  (it can jump from 2 to 4); it stays Pending on CPU requests (3 x 750m = 2250m > 1750m),
  CA matches its nodeSelector to the right pool using the annotations above and raises
  gateway-md, inventory-md or payments-md 1 -> 2; CAPA launches a second `t3.micro` for
  that service only, where the 3rd and 4th pods schedule (2 per VPS). Baseline node
  count: 3 service micro VPS + 1 platform `t3.small`; max: 6 service micro VPS + platform
  (4 -> 7 workers). Per-service max 2 VPS (4 replicas, 2 per VPS) is a cost ceiling:
  raise both the HPA maxReplicas and the matching MachineDeployment max-size together.
  After load stops, HPAs return to 2 and CA drains/removes the now-empty node after
  ~2 minutes. Locally the base manifest stays at 100m requests, gateway/inventory min 1
  / max 2 and 3, payments fixed at 1, with no nodeSelectors or anti-affinity.
  Worker KubeadmConfigTemplates for gateway/inventory/payments pre-pull their service
  image at bootstrap (non-blocking `systemd-run` + `ctr -n k8s.io images pull`, retries,
  new workers only); this is part of `infra/aws/capi/templates/cluster.yaml.tpl`, not an
  add-on, and is not yet live-tested.
* Opt out: re-run `install-addons.sh --without-cluster-autoscaler` (or omit/delete the
  Deployment); the MachineDeployment annotations are harmless without CA. Remove the
  Deployment manually if an older run installed it: `kubectl -n cluster-autoscaler delete deployment cluster-autoscaler`.
* The earlier one-pod-per-VPS layout was exercised live on 2026-12-17, and the
  two-pods-per-VPS layout and its 3rd-replica node scale-out were exercised live later
  the same day (gateway and inventory: 2->4 Pending, CA `TriggeredScaleUp` on the Pending
  pods, two new `t3.micro` VPS, 4/4 ready pods per service, then scale-in to 5 nodes).
  Subsequent runs verified the `DB_POOL_MAX` connection cap (20:23: max 40 connections,
  RDS CPU 37.6%, 5 failed requests, gateway 5xx 0, inventory gRPC errors 0) and the
  cached catalog (08:43: 160 VUs, 442,898 requests, 1,005.8 req/s avg, steady p95 below
  50 ms); a 22:07 cached 240 VU run reached 1,246.2 req/s avg and 1,811.9 req/s 1m max.
  The payments HPA is still not exercised by products-only load (no checkout traffic),
  and the HPA `minReplicas: 2` baseline, worker image pre-pull, 320 VUs and `aws-up.sh`
  end to end remain unverified live. See `docs/aws-test-plan.md`.
  `install-addons.sh --without-cluster-autoscaler` reverts to HPA-only pod scaling.

## Version sources

* Calico v3.33.1: tested Kubernetes versions 1.35, 1.36, 1.37.
* Gateway API v1.7.0 + NGF chart 2.9.2: same pair as `infra/scripts/install-addons.ps1`
  (local stack).
* metrics-server chart 3.14.0 / metrics-server v0.9.x: same chart as local.
* Prometheus v3.17.0 (image `quay.io/prometheus/prometheus:v3.17.0`), same version as the local
  kube-prometheus-stack README; config syntax validated with official `promtool` v3.17.0.
* Cluster Autoscaler `cluster-autoscaler-1.35.3` (matches workload K8s 1.35; open-source
  `kubernetes/autoscaler`, Apache-2.0; CAPI provider and
  `--clusterapi-cloud-config-authoritative` verified in the 1.35.3 source).
