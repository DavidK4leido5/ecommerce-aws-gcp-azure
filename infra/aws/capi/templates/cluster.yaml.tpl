# Cluster API v1.15.0 + CAPA v2.13.1 self-managed workload cluster on the existing Terraform VPC.
# Rendered by infra/aws/capi/render-cluster.sh (envsubst); do not apply this .tpl directly.
# All workload-cluster CAPI objects live in namespace "capi" on the manager K3s cluster.
# Control-plane API endpoint: CAPA-managed internal classic ELB in the existing public
# subnets (scheme: internal, so the API is only reachable inside the VPC). CAPA's
# kubeadm control plane cannot run with loadBalancerType=disabled (machines fail with
# "APIServer ELB not available" / "unknown load balancer type disabled"), so the ELB is
# required; it reuses WORKLOAD_SECURITY_GROUP_ID via securityGroupOverrides. The
# manager EIP HAProxy still provides public ingress on :443/:80 and an admin :6443 path.
# Every workload node also resolves MANAGER_PUBLIC_DNS to MANAGER_PRIVATE_IP via
# /etc/hosts so the admin HAProxy :6443 path and certSAN stay inside the VPC.
---
apiVersion: v1
kind: Namespace
metadata:
  name: capi
  labels:
    app.kubernetes.io/part-of: ecommerce
---
apiVersion: cluster.x-k8s.io/v1beta1
kind: Cluster
metadata:
  name: ecommerce-workload
  namespace: capi
  labels:
    ccm: external
    app.kubernetes.io/part-of: ecommerce
spec:
  clusterNetwork:
    pods:
      cidrBlocks:
        - 192.168.0.0/16
    services:
      cidrBlocks:
        - 10.96.0.0/12
  # No controlPlaneEndpoint here: CAPA creates the internal API-server ELB, writes its
  # DNS name to AWSCluster.spec.controlPlaneEndpoint, and the CAPI Cluster controller
  # copies it into this Cluster. KCP/workers then use the ELB endpoint for kubeadm.
  controlPlaneRef:
    apiVersion: controlplane.cluster.x-k8s.io/v1beta1
    kind: KubeadmControlPlane
    name: ecommerce-workload-control-plane
  infrastructureRef:
    apiVersion: infrastructure.cluster.x-k8s.io/v1beta2
    kind: AWSCluster
    name: ecommerce-workload
---
# Existing VPC/subnets + Terraform workload SG. CAPA creates one internal classic ELB
# for the API server (required by CAPA's kubeadm control plane). securityGroupOverrides
# redirects every CAPA security-group role (including apiserver-lb/lb) to the single
# Terraform WORKLOAD_SECURITY_GROUP_ID, so CAPA creates zero security groups and the
# ELB + all machines share that SG (6443 stays private to the VPC/admin_cidr).
apiVersion: infrastructure.cluster.x-k8s.io/v1beta2
kind: AWSCluster
metadata:
  name: ecommerce-workload
  namespace: capi
  labels:
    app.kubernetes.io/part-of: ecommerce
spec:
  region: ${AWS_REGION}
  sshKeyName: ${SSH_KEY_NAME}
  # Internal classic ELB for the API server. Required for CAPA's kubeadm control plane:
  # a disabled LB only works with externally managed control planes. The ELB lives in
  # the two public subnets and reuses the workload SG (no 6443 ingress from 0.0.0.0/0).
  controlPlaneLoadBalancer:
    loadBalancerType: classic
    scheme: internal
  imageLookupFormat: "capa-ami-{{.BaseOS}}-?{{.K8sVersion}}-*"
  imageLookupOrg: "819546954734"
  imageLookupBaseOS: ubuntu-24.04
  network:
    vpc:
      id: ${VPC_ID}
    subnets:
${PUBLIC_SUBNETS_YAML}
    securityGroupOverrides:
      apiserver-lb: ${WORKLOAD_SECURITY_GROUP_ID}
      lb: ${WORKLOAD_SECURITY_GROUP_ID}
      controlplane: ${WORKLOAD_SECURITY_GROUP_ID}
      node: ${WORKLOAD_SECURITY_GROUP_ID}
---
# Single control plane (t3.small x86_64, Free Tier eligible) managed by KCP.
# CAPA's Ubuntu 24.04 AMIs (owner 819546954734) are x86_64 only, so workers are x86_64
# t3.micro "micro VPS" instances (2 vCPU, 1 GiB, no swap: kubelet defaults to
# failSwapOn=true); the manager is arm64 t4g.small on a Canonical AMI (see Terraform).
# apiServer.certSANs includes the EIP public DNS name and the EIP itself so TLS verifies
# for both the DNS endpoint and direct-IP debugging. Kubelet uses the external AWS CCM
# (cloud-provider=external), which is installed by the ClusterResourceSet below.
apiVersion: controlplane.cluster.x-k8s.io/v1beta1
kind: KubeadmControlPlane
metadata:
  name: ecommerce-workload-control-plane
  namespace: capi
  labels:
    app.kubernetes.io/part-of: ecommerce
spec:
  replicas: 1
  version: ${KUBERNETES_VERSION}
  machineTemplate:
    infrastructureRef:
      apiVersion: infrastructure.cluster.x-k8s.io/v1beta2
      kind: AWSMachineTemplate
      name: ecommerce-workload-control-plane
  kubeadmConfigSpec:
    clusterConfiguration:
      apiServer:
        certSANs:
          - ${MANAGER_PUBLIC_DNS}
          - ${MANAGER_PUBLIC_IP}
      controllerManager:
        extraArgs:
          cloud-provider: external
      networking:
        dnsDomain: cluster.local
        podSubnet: 192.168.0.0/16
        serviceSubnet: 10.96.0.0/12
    initConfiguration:
      nodeRegistration:
        kubeletExtraArgs:
          cloud-provider: external
        name: '{{ ds.meta_data.local_hostname }}'
    joinConfiguration:
      nodeRegistration:
        kubeletExtraArgs:
          cloud-provider: external
        name: '{{ ds.meta_data.local_hostname }}'
    # Keep the manager EIP DNS name pointed at the manager private IP (in-VPC path).
    preKubeadmCommands:
      - "grep -q '${MANAGER_PUBLIC_DNS}' /etc/hosts || echo '${MANAGER_PRIVATE_IP} ${MANAGER_PUBLIC_DNS}' >> /etc/hosts"
---
apiVersion: infrastructure.cluster.x-k8s.io/v1beta2
kind: AWSMachineTemplate
metadata:
  name: ecommerce-workload-control-plane
  namespace: capi
  labels:
    app.kubernetes.io/part-of: ecommerce
spec:
  template:
    spec:
      iamInstanceProfile: control-plane.cluster-api-provider-aws.sigs.k8s.io
      instanceType: ${CONTROL_PLANE_MACHINE_TYPE}
      # Subnets are public-only; CAPA needs an explicit true to pick a public subnet
      # (its default without publicIP is to filter for private subnets).
      publicIP: true
      sshKeyName: ${SSH_KEY_NAME}
      rootVolume:
        size: 20
        type: gp3
---
# ---------------------------------------------------------------------------
# Worker MachineDeployments = one dedicated VPS pool per microservice (t3.micro) + one
# shared platform pool (t3.small), all x86_64 and Free Tier eligible:
#   gateway-md   1-2  t3.micro  gateway pods only    (nodeSelector ecommerce.microservice=gateway)
#   inventory-md 1-2  t3.micro  inventory pods only  (nodeSelector ecommerce.microservice=inventory)
#   payments-md  1-2  t3.micro  payments pods only   (nodeSelector ecommerce.microservice=payments)
#   platform-md  1-1  t3.small  NGF + CoreDNS + metrics-server (nodeSelector ecommerce.microservice=platform)
# KubeadmConfigTemplate joinConfiguration sets the node label via kubelet --node-labels;
# gateway/inventory/payments workers also start a non-blocking systemd-run transient unit
# that pulls their service image in the background before join (--no-block), overlapping
# kubeadm join; failures only fail that transient unit and never block bootstrap.
# The AWS overlay adds the matching nodeSelector to each Deployment/Job and sets each app
# pod's CPU request to 750m (limit 1500m). A 2 vCPU t3.micro (2000m allocatable) minus
# Calico's 250m DaemonSet request leaves 1750m for app pods: 2 x 750m = 1500m fits, while
# a 3rd 750m pod does not (2250m + 250m > 2000m). There is no required podAntiAffinity;
# CPU requests alone enforce at most 2 app pods per VPS. Baseline is HPA minReplicas 2 for
# all three services: both replicas pack onto the first VPS with no new node (still one
# t3.micro per service). When HPA asks for more than 2 replicas (it may jump 2 -> 3/4 under
# high load), the extra pod stays Pending on CPU requests -> Cluster Autoscaler raises that
# service's pool 1 -> 2 -> CAPA launches another t3.micro -> the 3rd and 4th pods schedule
# there (2 per VPS). Rolling updates use
# maxSurge 0 / maxUnavailable 1 so a single-node pool never creates a 3rd Pending pod
# (maxSurge 1 would trigger Cluster Autoscaler during a normal rollout). Max cost ceiling
# stays 2 VPS per service; baseline is 1 VPS per service (2 app pods per service).
# Cluster Autoscaler (installed by default on the manager) reads the min/max +
# capacity/labels annotations below: capacity.cluster-autoscaler.kubernetes.io/labels lets
# its CAPI provider match a Pending pod's nodeSelector to the right pool; cpu/memory
# approximate the capacity available to pods (2 vCPU minus Calico 250m = 1750m, enough
# for 2 x 750m app pods but not a 3rd; t3.micro 1 GiB minus system reserve, t3.small 2 GiB
# minus add-on overhead). Without the labels annotation, the CAPI provider's template node
# would only carry standard labels (arch/os/zone) and nodeSelector-pinned pods would never
# trigger it.
# ---------------------------------------------------------------------------
apiVersion: cluster.x-k8s.io/v1beta1
kind: MachineDeployment
metadata:
  name: gateway-md
  namespace: capi
  labels:
    app.kubernetes.io/part-of: ecommerce
    app.kubernetes.io/component: gateway
  annotations:
    cluster.x-k8s.io/cluster-api-autoscaler-node-group-min-size: "1"
    cluster.x-k8s.io/cluster-api-autoscaler-node-group-max-size: "2"
    capacity.cluster-autoscaler.kubernetes.io/cpu: "1750m"
    capacity.cluster-autoscaler.kubernetes.io/memory: "768Mi"
    capacity.cluster-autoscaler.kubernetes.io/labels: "ecommerce.microservice=gateway"
spec:
  clusterName: ecommerce-workload
  replicas: ${GATEWAY_MD_REPLICAS}
  selector:
    matchLabels:
      cluster.x-k8s.io/cluster-name: ecommerce-workload
      cluster.x-k8s.io/deployment-name: gateway-md
  template:
    metadata:
      labels:
        cluster.x-k8s.io/cluster-name: ecommerce-workload
        cluster.x-k8s.io/deployment-name: gateway-md
        app.kubernetes.io/part-of: ecommerce
        app.kubernetes.io/component: gateway
    spec:
      clusterName: ecommerce-workload
      version: ${KUBERNETES_VERSION}
      bootstrap:
        configRef:
          apiVersion: bootstrap.cluster.x-k8s.io/v1beta1
          kind: KubeadmConfigTemplate
          name: gateway-md
      infrastructureRef:
        apiVersion: infrastructure.cluster.x-k8s.io/v1beta2
        kind: AWSMachineTemplate
        name: gateway-md
---
apiVersion: infrastructure.cluster.x-k8s.io/v1beta2
kind: AWSMachineTemplate
metadata:
  name: gateway-md
  namespace: capi
  labels:
    app.kubernetes.io/part-of: ecommerce
    app.kubernetes.io/component: gateway
spec:
  template:
    spec:
      iamInstanceProfile: nodes.cluster-api-provider-aws.sigs.k8s.io
      instanceType: ${WORKER_MACHINE_TYPE}
      publicIP: true
      sshKeyName: ${SSH_KEY_NAME}
      rootVolume:
        size: 20
        type: gp3
---
apiVersion: bootstrap.cluster.x-k8s.io/v1beta1
kind: KubeadmConfigTemplate
metadata:
  name: gateway-md
  namespace: capi
  labels:
    app.kubernetes.io/part-of: ecommerce
    app.kubernetes.io/component: gateway
spec:
  template:
    spec:
      preKubeadmCommands:
        - "grep -q '${MANAGER_PUBLIC_DNS}' /etc/hosts || echo '${MANAGER_PRIVATE_IP} ${MANAGER_PUBLIC_DNS}' >> /etc/hosts"
        # Pre-pull the gateway image in the background so it overlaps kubeadm join, node
        # registration and scheduling. systemd-run --no-block returns immediately; the pull
        # makes up to 5 attempts, 5s apart, in a transient unit; a failed pull only fails that
        # unit. The trailing || true keeps a systemd-run dispatch failure from breaking
        # cloud-init.
        - "systemd-run --unit=prepull-gateway-image --collect --no-block /bin/sh -c 'for i in 1 2 3 4 5; do /usr/local/bin/ctr -n k8s.io images pull ghcr.io/davidk4leido5/ecommerce-gateway:latest && exit 0; sleep 5; done; exit 1' || true"
      joinConfiguration:
        nodeRegistration:
          kubeletExtraArgs:
            cloud-provider: external
            node-labels: "ecommerce.microservice=gateway"
          name: '{{ ds.meta_data.local_hostname }}'
---
apiVersion: cluster.x-k8s.io/v1beta1
kind: MachineDeployment
metadata:
  name: inventory-md
  namespace: capi
  labels:
    app.kubernetes.io/part-of: ecommerce
    app.kubernetes.io/component: inventory
  annotations:
    cluster.x-k8s.io/cluster-api-autoscaler-node-group-min-size: "1"
    cluster.x-k8s.io/cluster-api-autoscaler-node-group-max-size: "2"
    capacity.cluster-autoscaler.kubernetes.io/cpu: "1750m"
    capacity.cluster-autoscaler.kubernetes.io/memory: "768Mi"
    capacity.cluster-autoscaler.kubernetes.io/labels: "ecommerce.microservice=inventory"
spec:
  clusterName: ecommerce-workload
  replicas: ${INVENTORY_MD_REPLICAS}
  selector:
    matchLabels:
      cluster.x-k8s.io/cluster-name: ecommerce-workload
      cluster.x-k8s.io/deployment-name: inventory-md
  template:
    metadata:
      labels:
        cluster.x-k8s.io/cluster-name: ecommerce-workload
        cluster.x-k8s.io/deployment-name: inventory-md
        app.kubernetes.io/part-of: ecommerce
        app.kubernetes.io/component: inventory
    spec:
      clusterName: ecommerce-workload
      version: ${KUBERNETES_VERSION}
      bootstrap:
        configRef:
          apiVersion: bootstrap.cluster.x-k8s.io/v1beta1
          kind: KubeadmConfigTemplate
          name: inventory-md
      infrastructureRef:
        apiVersion: infrastructure.cluster.x-k8s.io/v1beta2
        kind: AWSMachineTemplate
        name: inventory-md
---
apiVersion: infrastructure.cluster.x-k8s.io/v1beta2
kind: AWSMachineTemplate
metadata:
  name: inventory-md
  namespace: capi
  labels:
    app.kubernetes.io/part-of: ecommerce
    app.kubernetes.io/component: inventory
spec:
  template:
    spec:
      iamInstanceProfile: nodes.cluster-api-provider-aws.sigs.k8s.io
      instanceType: ${WORKER_MACHINE_TYPE}
      publicIP: true
      sshKeyName: ${SSH_KEY_NAME}
      rootVolume:
        size: 20
        type: gp3
---
apiVersion: bootstrap.cluster.x-k8s.io/v1beta1
kind: KubeadmConfigTemplate
metadata:
  name: inventory-md
  namespace: capi
  labels:
    app.kubernetes.io/part-of: ecommerce
    app.kubernetes.io/component: inventory
spec:
  template:
    spec:
      preKubeadmCommands:
        - "grep -q '${MANAGER_PUBLIC_DNS}' /etc/hosts || echo '${MANAGER_PRIVATE_IP} ${MANAGER_PUBLIC_DNS}' >> /etc/hosts"
        # Pre-pull the inventory image in the background so it overlaps kubeadm join, node
        # registration and scheduling. systemd-run --no-block returns immediately; the pull
        # makes up to 5 attempts, 5s apart, in a transient unit; a failed pull only fails that
        # unit. The trailing || true keeps a systemd-run dispatch failure from breaking
        # cloud-init.
        - "systemd-run --unit=prepull-inventory-image --collect --no-block /bin/sh -c 'for i in 1 2 3 4 5; do /usr/local/bin/ctr -n k8s.io images pull ghcr.io/davidk4leido5/ecommerce-inventory:latest && exit 0; sleep 5; done; exit 1' || true"
      joinConfiguration:
        nodeRegistration:
          kubeletExtraArgs:
            cloud-provider: external
            node-labels: "ecommerce.microservice=inventory"
          name: '{{ ds.meta_data.local_hostname }}'
---
apiVersion: cluster.x-k8s.io/v1beta1
kind: MachineDeployment
metadata:
  name: payments-md
  namespace: capi
  labels:
    app.kubernetes.io/part-of: ecommerce
    app.kubernetes.io/component: payments
  annotations:
    cluster.x-k8s.io/cluster-api-autoscaler-node-group-min-size: "1"
    cluster.x-k8s.io/cluster-api-autoscaler-node-group-max-size: "2"
    capacity.cluster-autoscaler.kubernetes.io/cpu: "1750m"
    capacity.cluster-autoscaler.kubernetes.io/memory: "768Mi"
    capacity.cluster-autoscaler.kubernetes.io/labels: "ecommerce.microservice=payments"
spec:
  clusterName: ecommerce-workload
  replicas: ${PAYMENTS_MD_REPLICAS}
  selector:
    matchLabels:
      cluster.x-k8s.io/cluster-name: ecommerce-workload
      cluster.x-k8s.io/deployment-name: payments-md
  template:
    metadata:
      labels:
        cluster.x-k8s.io/cluster-name: ecommerce-workload
        cluster.x-k8s.io/deployment-name: payments-md
        app.kubernetes.io/part-of: ecommerce
        app.kubernetes.io/component: payments
    spec:
      clusterName: ecommerce-workload
      version: ${KUBERNETES_VERSION}
      bootstrap:
        configRef:
          apiVersion: bootstrap.cluster.x-k8s.io/v1beta1
          kind: KubeadmConfigTemplate
          name: payments-md
      infrastructureRef:
        apiVersion: infrastructure.cluster.x-k8s.io/v1beta2
        kind: AWSMachineTemplate
        name: payments-md
---
apiVersion: infrastructure.cluster.x-k8s.io/v1beta2
kind: AWSMachineTemplate
metadata:
  name: payments-md
  namespace: capi
  labels:
    app.kubernetes.io/part-of: ecommerce
    app.kubernetes.io/component: payments
spec:
  template:
    spec:
      iamInstanceProfile: nodes.cluster-api-provider-aws.sigs.k8s.io
      instanceType: ${WORKER_MACHINE_TYPE}
      publicIP: true
      sshKeyName: ${SSH_KEY_NAME}
      rootVolume:
        size: 20
        type: gp3
---
apiVersion: bootstrap.cluster.x-k8s.io/v1beta1
kind: KubeadmConfigTemplate
metadata:
  name: payments-md
  namespace: capi
  labels:
    app.kubernetes.io/part-of: ecommerce
    app.kubernetes.io/component: payments
spec:
  template:
    spec:
      preKubeadmCommands:
        - "grep -q '${MANAGER_PUBLIC_DNS}' /etc/hosts || echo '${MANAGER_PRIVATE_IP} ${MANAGER_PUBLIC_DNS}' >> /etc/hosts"
        # Pre-pull the payments image in the background so it overlaps kubeadm join, node
        # registration and scheduling. systemd-run --no-block returns immediately; the pull
        # makes up to 5 attempts, 5s apart, in a transient unit; a failed pull only fails that
        # unit. The trailing || true keeps a systemd-run dispatch failure from breaking
        # cloud-init.
        - "systemd-run --unit=prepull-payments-image --collect --no-block /bin/sh -c 'for i in 1 2 3 4 5; do /usr/local/bin/ctr -n k8s.io images pull ghcr.io/davidk4leido5/ecommerce-payments:latest && exit 0; sleep 5; done; exit 1' || true"
      joinConfiguration:
        nodeRegistration:
          kubeletExtraArgs:
            cloud-provider: external
            node-labels: "ecommerce.microservice=payments"
          name: '{{ ds.meta_data.local_hostname }}'
---
# Platform pool (1 x t3.small, 2 vCPU / 2 GiB): shared cluster add-ons only. NGF controller,
# NGF data plane (NginxProxy pod nodeSelector), cert-generator Job, metrics-server (via
# infra/aws/addons/{ngf,metrics-server}-values.yaml) and CoreDNS (pinned by
# install-addons.sh) run here, so the three service micro VPS pools stay dedicated to their
# microservice's app pods (up to two per VPS; plus DaemonSets: Calico/kube-proxy). Platform
# carries all inbound API traffic through NGF, so it gets 2 GiB and better t3 CPU credits
# instead of 1 GiB; it is never autoscaled (max 1).
apiVersion: cluster.x-k8s.io/v1beta1
kind: MachineDeployment
metadata:
  name: platform-md
  namespace: capi
  labels:
    app.kubernetes.io/part-of: ecommerce
    app.kubernetes.io/component: platform
  annotations:
    cluster.x-k8s.io/cluster-api-autoscaler-node-group-min-size: "1"
    cluster.x-k8s.io/cluster-api-autoscaler-node-group-max-size: "1"
    capacity.cluster-autoscaler.kubernetes.io/cpu: "1750m"
    capacity.cluster-autoscaler.kubernetes.io/memory: "1600Mi"
    capacity.cluster-autoscaler.kubernetes.io/labels: "ecommerce.microservice=platform"
spec:
  clusterName: ecommerce-workload
  replicas: ${PLATFORM_MD_REPLICAS}
  selector:
    matchLabels:
      cluster.x-k8s.io/cluster-name: ecommerce-workload
      cluster.x-k8s.io/deployment-name: platform-md
  template:
    metadata:
      labels:
        cluster.x-k8s.io/cluster-name: ecommerce-workload
        cluster.x-k8s.io/deployment-name: platform-md
        app.kubernetes.io/part-of: ecommerce
        app.kubernetes.io/component: platform
    spec:
      clusterName: ecommerce-workload
      version: ${KUBERNETES_VERSION}
      bootstrap:
        configRef:
          apiVersion: bootstrap.cluster.x-k8s.io/v1beta1
          kind: KubeadmConfigTemplate
          name: platform-md
      infrastructureRef:
        apiVersion: infrastructure.cluster.x-k8s.io/v1beta2
        kind: AWSMachineTemplate
        name: platform-md
---
apiVersion: infrastructure.cluster.x-k8s.io/v1beta2
kind: AWSMachineTemplate
metadata:
  name: platform-md
  namespace: capi
  labels:
    app.kubernetes.io/part-of: ecommerce
    app.kubernetes.io/component: platform
spec:
  template:
    spec:
      iamInstanceProfile: nodes.cluster-api-provider-aws.sigs.k8s.io
      instanceType: ${PLATFORM_MACHINE_TYPE}
      publicIP: true
      sshKeyName: ${SSH_KEY_NAME}
      rootVolume:
        size: 20
        type: gp3
---
apiVersion: bootstrap.cluster.x-k8s.io/v1beta1
kind: KubeadmConfigTemplate
metadata:
  name: platform-md
  namespace: capi
  labels:
    app.kubernetes.io/part-of: ecommerce
    app.kubernetes.io/component: platform
spec:
  template:
    spec:
      preKubeadmCommands:
        - "grep -q '${MANAGER_PUBLIC_DNS}' /etc/hosts || echo '${MANAGER_PRIVATE_IP} ${MANAGER_PUBLIC_DNS}' >> /etc/hosts"
      joinConfiguration:
        nodeRegistration:
          kubeletExtraArgs:
            cloud-provider: external
            node-labels: "ecommerce.microservice=platform"
          name: '{{ ds.meta_data.local_hostname }}'
---
# ---------------------------------------------------------------------------
# External AWS Cloud Controller Manager (CCM) delivered via ClusterResourceSet.
# This is REQUIRED: kubelets run with cloud-provider=external, so until the CCM
# sets Node.spec.providerID and clears node.cloudprovider.kubernetes.io/uninitialized,
# CAPI cannot match Nodes to Machines and KCP never reports the control plane ready.
# The CRS applies this ConfigMap once (strategy ApplyOnce) after the workload
# kubeconfig exists. DaemonSet runs on control-plane nodes using the
# control-plane.cluster-api-provider-aws.sigs.k8s.io instance profile.
# Image: kubernetes/cloud-provider-aws v1.35.3 (matches workload K8s 1.35).
# ---------------------------------------------------------------------------
apiVersion: addons.cluster.x-k8s.io/v1beta1
kind: ClusterResourceSet
metadata:
  name: crs-ccm
  namespace: capi
spec:
  clusterSelector:
    matchLabels:
      ccm: external
  resources:
    - kind: ConfigMap
      name: cloud-controller-manager-addon
  strategy: ApplyOnce
---
apiVersion: v1
kind: ConfigMap
metadata:
  name: cloud-controller-manager-addon
  namespace: capi
  labels:
    app.kubernetes.io/part-of: ecommerce
data:
  aws-ccm-external.yaml: |
    ---
    apiVersion: apps/v1
    kind: DaemonSet
    metadata:
      name: aws-cloud-controller-manager
      namespace: kube-system
      labels:
        k8s-app: aws-cloud-controller-manager
    spec:
      selector:
        matchLabels:
          k8s-app: aws-cloud-controller-manager
      updateStrategy:
        type: RollingUpdate
      template:
        metadata:
          labels:
            k8s-app: aws-cloud-controller-manager
        spec:
          nodeSelector:
            node-role.kubernetes.io/control-plane: ""
          tolerations:
            - key: node.cloudprovider.kubernetes.io/uninitialized
              value: "true"
              effect: NoSchedule
            - key: node-role.kubernetes.io/control-plane
              effect: NoSchedule
          affinity:
            nodeAffinity:
              requiredDuringSchedulingIgnoredDuringExecution:
                nodeSelectorTerms:
                  - matchExpressions:
                      - key: node-role.kubernetes.io/control-plane
                        operator: Exists
          serviceAccountName: cloud-controller-manager
          containers:
            - name: aws-cloud-controller-manager
              image: registry.k8s.io/provider-aws/cloud-controller-manager:v1.35.3
              imagePullPolicy: IfNotPresent
              args:
                - --v=2
                - --cloud-provider=aws
                - --use-service-account-credentials=true
                - --configure-cloud-routes=false
              resources:
                requests:
                  cpu: 100m
                  memory: 128Mi
                limits:
                  cpu: 300m
                  memory: 256Mi
          hostNetwork: true
    ---
    apiVersion: v1
    kind: ServiceAccount
    metadata:
      name: cloud-controller-manager
      namespace: kube-system
    ---
    apiVersion: rbac.authorization.k8s.io/v1
    kind: RoleBinding
    metadata:
      name: cloud-controller-manager:apiserver-authentication-reader
      namespace: kube-system
    roleRef:
      apiGroup: rbac.authorization.k8s.io
      kind: Role
      name: extension-apiserver-authentication-reader
    subjects:
      - apiGroup: ""
        kind: ServiceAccount
        name: cloud-controller-manager
        namespace: kube-system
    ---
    apiVersion: rbac.authorization.k8s.io/v1
    kind: ClusterRole
    metadata:
      name: system:cloud-controller-manager
    rules:
      - apiGroups:
          - ""
        resources:
          - events
        verbs:
          - create
          - patch
          - update
      - apiGroups:
          - ""
        resources:
          - nodes
        verbs:
          - "*"
      - apiGroups:
          - ""
        resources:
          - nodes/status
        verbs:
          - patch
      - apiGroups:
          - ""
        resources:
          - services
        verbs:
          - list
          - patch
          - update
          - watch
      - apiGroups:
          - ""
        resources:
          - services/status
        verbs:
          - list
          - patch
          - update
          - watch
      - apiGroups:
          - ""
        resources:
          - serviceaccounts
        verbs:
          - create
          - get
          - list
          - watch
      - apiGroups:
          - ""
        resources:
          - persistentvolumes
        verbs:
          - get
          - list
          - update
          - watch
      - apiGroups:
          - ""
        resources:
          - configmaps
        verbs:
          - list
          - watch
      - apiGroups:
          - ""
        resources:
          - endpoints
        verbs:
          - create
          - get
          - list
          - watch
          - update
      - apiGroups:
          - coordination.k8s.io
        resources:
          - leases
        verbs:
          - create
          - get
          - list
          - watch
          - update
      - apiGroups:
          - ""
        resources:
          - serviceaccounts/token
        verbs:
          - create
    ---
    kind: ClusterRoleBinding
    apiVersion: rbac.authorization.k8s.io/v1
    metadata:
      name: system:cloud-controller-manager
    roleRef:
      apiGroup: rbac.authorization.k8s.io
      kind: ClusterRole
      name: system:cloud-controller-manager
    subjects:
      - apiGroup: ""
        kind: ServiceAccount
        name: cloud-controller-manager
        namespace: kube-system
