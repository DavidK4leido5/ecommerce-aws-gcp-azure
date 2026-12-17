# Workload-cluster add-ons (AWS)

Installed by `infra/aws/scripts/install-addons.sh` on the **workload** cluster unless noted.
The full run order and design rationale live in `infra/aws/capi/README.md`.

| Add-on | Version | How it is installed |
| --- | --- | --- |
| AWS Cloud Controller Manager (CCM) | v1.35.3 | Not here: embedded as a `ClusterResourceSet` (`crs-ccm`) + ConfigMap in `infra/aws/capi/templates/cluster.yaml.tpl`. Required for Node providerID / uninitialized taint (see README). |
| Calico CNI | v3.33.1 | Downloaded from the pinned Calico release at install time (sha256 checked), applied with `kubectl apply`. Default pod CIDR 192.168.0.0/16 matches `Cluster.spec.clusterNetwork`. |
| Gateway API CRDs | v1.7.0 | Downloaded from the pinned Gateway API release (sha256 checked), `standard-install.yaml`, applied before NGF. |
| NGINX Gateway Fabric | chart 2.9.2 | `helm upgrade --install ngf oci://ghcr.io/nginx/charts/nginx-gateway-fabric --version 2.9.2 -n nginx-gateway --create-namespace -f infra/aws/addons/ngf-values.yaml` against the workload kubeconfig. Controller, data plane and cert-generator are pinned to `ecommerce.microservice=platform` (the `platform-md` micro VPS). |
| metrics-server | chart 3.14.0 | Helm chart in `kube-system` with `infra/aws/addons/metrics-server-values.yaml` (`args: [--kubelet-insecure-tls]`; kubeadm kubelet serving certs are self-signed). Exposes `metrics.k8s.io` for HPAs and `kubectl top`; pinned to `ecommerce.microservice=platform`. |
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
  `ecommerce.microservice: platform`, so every shared add-on pod runs on `platform-md`
  and the three service micro VPS pools stay dedicated to their microservice pods
  (gateway/inventory/payments). Calico and kube-proxy are DaemonSets on every node; AWS
  CCM runs on the control plane.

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
* RBAC: ClusterRole `cluster-autoscaler-management` grants read on CAPI objects and
  update/patch on MachineDeployments and their scale subresource. The workload kubeconfig
  is the admin kubeconfig from `clusterctl get kubeconfig`, so no extra workload RBAC is
  needed.
* Node-group bounds come from annotations already present on the MachineDeployments in
  `infra/aws/capi/templates/cluster.yaml.tpl`:
  `cluster.x-k8s.io/cluster-api-autoscaler-node-group-min-size` / `-max-size`
  (gateway-md 1-2, inventory-md 1-2, payments-md 1-1, platform-md 1-1).
* Each MachineDeployment also carries
  `capacity.cluster-autoscaler.kubernetes.io/{cpu,memory,labels}` annotations
  (`1750m`, `768Mi`, `ecommerce.microservice=<pool>`). The CAPI provider builds its
  scale-up template node from these annotations and existing node labels. The labels
  annotation is required for nodeSelector matching: standard node labels extracted by
  the provider do not include `ecommerce.microservice`, so without it a Pending
  gateway/inventory pod would not select any pool to grow.
* CA only scales nodes when pods are Pending due to insufficient resources; HPA does
  the pod-level scaling first. The AWS overlay (`infra/k8s/overlays/aws/kustomization.yaml`)
  raises gateway/inventory CPU requests to `500m` and limits to `1000m`, sets their HPA
  `maxReplicas` to `4` at 60% CPU, and adds `nodeSelector: ecommerce.microservice=<pool>`
  to each app Deployment and migration Job; `payments` stays at 1 pod. Each worker is a
  `t3.micro` (2 vCPU, 1 GiB). After Calico's 250m request, ~1.75 vCPU is free for app
  pods, so one gateway or inventory micro VPS fits 3 pods at 500m requests (1500m); the
  4th pod (2000m total) stays Pending. CA matches the Pending pod's nodeSelector to the
  pool using the annotations above and bumps that MachineDeployment (gateway-md or
  inventory-md 1 -> 2); CAPA launches a second `t3.micro` only for that service. At peak,
  workers range from 4 to 6 micro VPS (3 services + platform baseline, +1 gateway, +1
  inventory). After load stops, HPAs return to 1/1 and CA drains/removes the extra pool
  node after ~2 minutes. Locally the base manifest stays at 100m requests, HPA max 2/3,
  with no nodeSelectors. A 1 GiB worker running 3 pods plus system processes is tight on
  memory; first live tuning may adjust requests/limits or HPA bounds.
* Opt out: re-run `install-addons.sh --without-cluster-autoscaler` (or omit/delete the
  Deployment); the MachineDeployment annotations are harmless without CA. Remove the
  Deployment manually if an older run installed it: `kubectl -n cluster-autoscaler delete deployment cluster-autoscaler`.
* Not yet exercised live end to end (dedicated micro VPS layout and node scale-out are
  statically validated only); `install-addons.sh --without-cluster-autoscaler` reverts to
  HPA-only pod scaling.

## Version sources

* Calico v3.33.1: tested Kubernetes versions 1.35, 1.36, 1.37.
* Gateway API v1.7.0 + NGF chart 2.9.2: same pair as `infra/scripts/install-addons.ps1`
  (local stack).
* metrics-server chart 3.14.0 / metrics-server v0.9.x: same chart as local.
* Cluster Autoscaler `cluster-autoscaler-1.35.3` (matches workload K8s 1.35; open-source
  `kubernetes/autoscaler`, Apache-2.0; CAPI provider and
  `--clusterapi-cloud-config-authoritative` verified in the 1.35.3 source).
