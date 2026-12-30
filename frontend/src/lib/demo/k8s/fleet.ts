/**
 * The Kubernetes fleet of the demo: four clusters, their nodes and what runs
 * on them, from which every Kubernetes screen of the demo is answered.
 *
 * The story it tells:
 *  - prod-rke2, deployed by ProxCenter on the Production Cluster: three
 *    servers and nine workers on the k8s-master-* and k8s-worker-* VMs of the
 *    inventory, the shop and payments in production, the Proxmox CSI driver,
 *    MetalLB, Velero, cert-manager, Argo CD, Istio, Trivy and OpenCost; one
 *    reporting job that keeps restarting;
 *  - dev-k3s, deployed on the dev-env-* VMs: the developers' cluster, a
 *    preview environment that cannot be scheduled;
 *  - ci-kubeadm, imported, on the gitlab-runner-* VMs: the CI runners;
 *  - edge-talos, imported, bare metal at a remote site (no Proxmox): a sensor
 *    gateway crash-looping, an image that cannot be pulled, a node short of
 *    memory and a failed firmware job, so the Problems tab has a story.
 *
 * Nothing is random: names, placements and loads derive from a hash of the
 * object, so a screen reads the same thing from one refresh to the next, and
 * the problems are found by the product's own detectIssues() on these lists.
 */

import type { EventItem, NodeUtilization, ResourceListItem } from '@/lib/k8s/types'
import type { NodeVm } from '@/lib/k8s/server/nodeVms'
import type { FleetClusterSummary, FleetProblem } from '@/lib/k8s/fleet'
import { detectIssues, type Issue } from '@/lib/k8s/issues'

export const DEMO_PROD_CONNECTION = 'demo-pve-cluster-001'
const PROD_CONNECTION_NAME = 'Production Cluster'

export function k8sHash(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

const ALPHABET = 'bcdfghjklmnpqrstvwxz2456789'
function suffix(seed: string, len: number): string {
  let h = k8sHash(seed)
  let out = ''
  for (let i = 0; i < len; i++) {
    out += ALPHABET[h % ALPHABET.length]
    h = Math.floor(h / ALPHABET.length) || k8sHash(seed + i)
  }
  return out
}

export function uidOf(seed: string): string {
  const hex = (n: number) => k8sHash(`${seed}:${n}`).toString(16).padStart(8, '0')
  const a = hex(1), b = hex(2), c = hex(3), d = hex(4)
  return `${a}-${b.slice(0, 4)}-4${b.slice(5, 8)}-a${c.slice(1, 4)}-${c.slice(4)}${d}`
}

export function isoAgo(ms: number): string {
  return new Date(Date.now() - ms).toISOString()
}
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

// ── Definitions ─────────────────────────────────────────────────────────────

export interface DemoK8sNode {
  name: string
  role: 'control-plane' | 'worker'
  ip: string
  cores: number
  memGiB: number
  /** Usage now, in percent of allocatable. */
  cpuPct: number
  memPct: number
  /** The Proxmox VM behind it, when it has one. */
  vm?: { vmid: number; pveNode: string }
  pressure?: string
  notReady?: boolean
}

type PodTrouble =
  | { reason: 'CrashLoopBackOff'; restarts: number }
  | { reason: 'ImagePullBackOff' }
  | { reason: 'Unschedulable' }
  | { reason: 'Restarting'; restarts: number }

export interface DemoK8sApp {
  namespace: string
  name: string
  kind: 'deployment' | 'statefulset' | 'daemonset'
  replicas: number
  image: string
  /** Containers beside the main one (sidecars). */
  sidecars?: string[]
  /** Daemonsets: only on these roles (default every node). */
  on?: 'control-plane' | 'worker'
  service?: { type: 'ClusterIP' | 'LoadBalancer' | 'NodePort'; ports: string; ip?: string }
  host?: string
  pvcGi?: number
  /** Trouble of the pod of this index. */
  trouble?: { index: number } & PodTrouble
  /** Helm chart that installed it: chart, version, app version. */
  chart?: [string, string, string]
  cpuReq?: string
  memReq?: string
}

export interface DemoK8sJob { namespace: string; name: string; status: 'Complete' | 'Failed' | 'Running'; agoMs: number; image: string; cron?: string }

export interface DemoK8sCluster {
  id: string
  name: string
  distro: 'rke2' | 'k3s' | 'talos' | 'kubeadm'
  source: 'deployed' | 'imported'
  version: string
  apiServerUrl: string
  connectionId: string | null
  healthState: 'healthy' | 'degraded'
  createdDaysAgo: number
  nodes: DemoK8sNode[]
  apps: DemoK8sApp[]
  jobs: DemoK8sJob[]
  integrations: { trivy: boolean; opencost: boolean; hubble: boolean; istio: boolean }
  /** Days before the API server certificate expires. */
  apiCertDays: number
  /** Add-ons installed by ProxCenter (Infrastructure card). */
  bricks: { csi: boolean; metallb: boolean }
}

const N = (name: string, role: DemoK8sNode['role'], ip: string, cores: number, memGiB: number, cpuPct: number, memPct: number, vm?: DemoK8sNode['vm'], extra: Partial<DemoK8sNode> = {}): DemoK8sNode =>
  ({ name, role, ip, cores, memGiB, cpuPct, memPct, ...(vm ? { vm } : {}), ...extra })

const PROD_NODES: DemoK8sNode[] = [
  N('k8s-master-01', 'control-plane', '10.10.20.11', 4, 8, 22, 61, { vmid: 208, pveNode: 'pve-node-08' }),
  N('k8s-master-02', 'control-plane', '10.10.20.12', 4, 16, 18, 38, { vmid: 209, pveNode: 'pve-node-10' }),
  N('k8s-master-03', 'control-plane', '10.10.20.13', 2, 2, 31, 72, { vmid: 210, pveNode: 'pve-node-02' }),
  N('k8s-worker-01', 'worker', '10.10.20.21', 2, 2, 46, 70, { vmid: 211, pveNode: 'pve-node-01' }),
  N('k8s-worker-02', 'worker', '10.10.20.22', 8, 24, 58, 66, { vmid: 212, pveNode: 'pve-node-12' }),
  N('k8s-worker-03', 'worker', '10.10.20.23', 2, 2, 39, 63, { vmid: 213, pveNode: 'pve-node-02' }),
  N('k8s-worker-04', 'worker', '10.10.20.24', 4, 8, 27, 52, { vmid: 214, pveNode: 'pve-node-12' }),
  N('k8s-worker-05', 'worker', '10.10.20.25', 8, 16, 63, 71, { vmid: 215, pveNode: 'pve-node-08' }),
  N('k8s-worker-06', 'worker', '10.10.20.26', 8, 16, 34, 48, { vmid: 216, pveNode: 'pve-node-01' }),
  N('k8s-worker-07', 'worker', '10.10.20.27', 8, 16, 12, 29, { vmid: 265, pveNode: 'pve-node-09' }),
  N('k8s-worker-08', 'worker', '10.10.20.28', 8, 16, 41, 57, { vmid: 266, pveNode: 'pve-node-07' }),
  N('k8s-worker-09', 'worker', '10.10.20.29', 4, 8, 24, 44, { vmid: 267, pveNode: 'pve-node-12' }),
]

const A = (namespace: string, name: string, kind: DemoK8sApp['kind'], replicas: number, image: string, extra: Partial<DemoK8sApp> = {}): DemoK8sApp =>
  ({ namespace, name, kind, replicas, image, ...extra })

const RKE2_SYSTEM: DemoK8sApp[] = [
  A('kube-system', 'rke2-coredns-rke2-coredns', 'deployment', 2, 'rancher/hardened-coredns:v1.12.2', { service: { type: 'ClusterIP', ports: '53/UDP,53/TCP' }, chart: ['rke2-coredns', '1.42.302', '1.12.2'] }),
  A('kube-system', 'rke2-metrics-server', 'deployment', 1, 'rancher/hardened-k8s-metrics-server:v0.8.0', { chart: ['rke2-metrics-server', '3.12.203', '0.8.0'] }),
  A('kube-system', 'rke2-canal', 'daemonset', 0, 'rancher/hardened-calico:v3.30.2', { sidecars: ['kube-flannel'], chart: ['rke2-canal', 'v3.30.2-build2025', 'v3.30.2'] }),
  A('kube-system', 'rke2-ingress-nginx-controller', 'daemonset', 0, 'rancher/nginx-ingress-controller:v1.12.4', { on: 'worker', chart: ['rke2-ingress-nginx', '4.12.401', '1.12.4'] }),
  A('kube-system', 'rke2-snapshot-controller', 'deployment', 1, 'rancher/hardened-snapshot-controller:v8.2.0'),
]

const PROD_APPS: DemoK8sApp[] = [
  ...RKE2_SYSTEM,
  A('csi-proxmox', 'proxmox-csi-plugin-controller', 'deployment', 1, 'ghcr.io/sergelogvinov/proxmox-csi-controller:v0.13.0', { sidecars: ['csi-attacher', 'csi-provisioner', 'csi-resizer'], chart: ['proxmox-csi-plugin', '0.5.17', 'v0.13.0'] }),
  A('csi-proxmox', 'proxmox-csi-plugin-node', 'daemonset', 0, 'ghcr.io/sergelogvinov/proxmox-csi-node:v0.13.0', { on: 'worker', sidecars: ['csi-node-driver-registrar', 'liveness-probe'] }),
  A('metallb-system', 'metallb-controller', 'deployment', 1, 'quay.io/metallb/controller:v0.15.2', { chart: ['metallb', '0.16.2', 'v0.15.2'] }),
  A('metallb-system', 'metallb-speaker', 'daemonset', 0, 'quay.io/metallb/speaker:v0.15.2', { on: 'worker' }),
  A('velero', 'velero', 'deployment', 1, 'velero/velero:v1.17.0', { chart: ['velero', '11.0.0', '1.17.0'] }),
  A('velero', 'node-agent', 'daemonset', 0, 'velero/velero:v1.17.0', { on: 'worker' }),
  A('cert-manager', 'cert-manager', 'deployment', 1, 'quay.io/jetstack/cert-manager-controller:v1.18.2', { chart: ['cert-manager', 'v1.18.2', 'v1.18.2'] }),
  A('cert-manager', 'cert-manager-webhook', 'deployment', 1, 'quay.io/jetstack/cert-manager-webhook:v1.18.2'),
  A('cert-manager', 'cert-manager-cainjector', 'deployment', 1, 'quay.io/jetstack/cert-manager-cainjector:v1.18.2'),
  A('argocd', 'argocd-server', 'deployment', 2, 'quay.io/argoproj/argocd:v3.1.4', { service: { type: 'ClusterIP', ports: '80/TCP,443/TCP' }, host: 'argocd.prod.acme.internal', chart: ['argo-cd', '8.3.0', 'v3.1.4'] }),
  A('argocd', 'argocd-repo-server', 'deployment', 2, 'quay.io/argoproj/argocd:v3.1.4'),
  A('argocd', 'argocd-application-controller', 'statefulset', 1, 'quay.io/argoproj/argocd:v3.1.4'),
  A('argocd', 'argocd-redis', 'deployment', 1, 'public.ecr.aws/docker/library/redis:7.2.8-alpine'),
  A('istio-system', 'istiod', 'deployment', 2, 'docker.io/istio/pilot:1.27.1', { chart: ['istiod', '1.27.1', '1.27.1'] }),
  A('monitoring', 'prometheus-kube-prometheus-stack-prometheus', 'statefulset', 1, 'quay.io/prometheus/prometheus:v3.5.0', { sidecars: ['config-reloader'], pvcGi: 50, chart: ['kube-prometheus-stack', '77.5.0', 'v0.85.0'] }),
  A('monitoring', 'alertmanager-kube-prometheus-stack-alertmanager', 'statefulset', 1, 'quay.io/prometheus/alertmanager:v0.28.1', { pvcGi: 5 }),
  A('monitoring', 'kube-prometheus-stack-grafana', 'deployment', 1, 'docker.io/grafana/grafana:12.1.1', { sidecars: ['grafana-sc-dashboard'], service: { type: 'ClusterIP', ports: '80/TCP' }, host: 'grafana.prod.acme.internal', pvcGi: 10 }),
  A('monitoring', 'kube-prometheus-stack-kube-state-metrics', 'deployment', 1, 'registry.k8s.io/kube-state-metrics/kube-state-metrics:v2.16.0'),
  A('monitoring', 'kube-prometheus-stack-prometheus-node-exporter', 'daemonset', 0, 'quay.io/prometheus/node-exporter:v1.9.1'),
  A('trivy-system', 'trivy-operator', 'deployment', 1, 'mirror.gcr.io/aquasec/trivy-operator:0.28.0', { chart: ['trivy-operator', '0.30.0', '0.28.0'] }),
  A('opencost', 'opencost', 'deployment', 1, 'ghcr.io/opencost/opencost:1.117.3', { sidecars: ['opencost-ui'], chart: ['opencost', '2.3.2', '1.117.3'] }),
  A('shop', 'storefront', 'deployment', 3, 'harbor.acme.internal/shop/storefront:4.12.0', { sidecars: ['istio-proxy'], service: { type: 'ClusterIP', ports: '8080/TCP' }, host: 'shop.acme.com', cpuReq: '250m', memReq: '512Mi' }),
  A('shop', 'cart', 'deployment', 2, 'harbor.acme.internal/shop/cart:2.7.3', { sidecars: ['istio-proxy'], service: { type: 'ClusterIP', ports: '8080/TCP' }, cpuReq: '200m', memReq: '256Mi' }),
  A('shop', 'checkout', 'deployment', 2, 'harbor.acme.internal/shop/checkout:3.1.0', { sidecars: ['istio-proxy'], service: { type: 'ClusterIP', ports: '8080/TCP' }, cpuReq: '200m', memReq: '384Mi' }),
  A('shop', 'catalog-api', 'deployment', 2, 'harbor.acme.internal/shop/catalog-api:5.0.2', { sidecars: ['istio-proxy'], service: { type: 'ClusterIP', ports: '8080/TCP' }, cpuReq: '300m', memReq: '512Mi' }),
  A('shop', 'postgres', 'statefulset', 1, 'docker.io/bitnami/postgresql:17.6.0', { service: { type: 'ClusterIP', ports: '5432/TCP' }, pvcGi: 40, chart: ['postgresql', '16.7.27', '17.6.0'], cpuReq: '500m', memReq: '2Gi' }),
  A('shop', 'redis', 'statefulset', 1, 'docker.io/bitnami/redis:8.2.1', { service: { type: 'ClusterIP', ports: '6379/TCP' }, pvcGi: 8, chart: ['redis', '22.0.7', '8.2.1'] }),
  A('payments', 'payments-api', 'deployment', 3, 'harbor.acme.internal/payments/api:1.19.4', { sidecars: ['istio-proxy'], service: { type: 'LoadBalancer', ports: '443:31443/TCP', ip: '10.10.20.240' }, cpuReq: '300m', memReq: '512Mi' }),
  A('payments', 'ledger-worker', 'deployment', 2, 'harbor.acme.internal/payments/ledger-worker:1.19.4', { sidecars: ['istio-proxy'], cpuReq: '200m', memReq: '256Mi' }),
  A('reporting', 'reporting-batch', 'deployment', 1, 'harbor.acme.internal/data/reporting-batch:0.9.7', { trouble: { index: 0, reason: 'Restarting', restarts: 7 }, cpuReq: '500m', memReq: '1Gi' }),
]

const DEV_NODES: DemoK8sNode[] = [
  N('dev-env-01', 'control-plane', '10.10.30.11', 2, 2, 28, 66, { vmid: 221, pveNode: 'pve-node-04' }),
  N('dev-env-02', 'worker', '10.10.30.12', 4, 16, 21, 41, { vmid: 222, pveNode: 'pve-node-11' }),
  N('dev-env-03', 'worker', '10.10.30.13', 4, 16, 17, 35, { vmid: 223, pveNode: 'pve-node-05' }),
]

const K3S_SYSTEM: DemoK8sApp[] = [
  A('kube-system', 'coredns', 'deployment', 1, 'rancher/mirrored-coredns-coredns:1.12.3', { service: { type: 'ClusterIP', ports: '53/UDP,53/TCP' } }),
  A('kube-system', 'local-path-provisioner', 'deployment', 1, 'rancher/local-path-provisioner:v0.0.32'),
  A('kube-system', 'metrics-server', 'deployment', 1, 'rancher/mirrored-metrics-server:v0.8.0'),
  A('kube-system', 'traefik', 'deployment', 1, 'rancher/mirrored-library-traefik:3.5.1', { service: { type: 'LoadBalancer', ports: '80:30080/TCP,443:30443/TCP', ip: '10.10.30.11' }, chart: ['traefik', '37.1.1', 'v3.5.1'] }),
  A('kube-system', 'svclb-traefik', 'daemonset', 0, 'rancher/klipper-lb:v0.4.13'),
]

const DEV_APPS: DemoK8sApp[] = [
  ...K3S_SYSTEM,
  A('team-api', 'orders-api', 'deployment', 1, 'harbor.acme.internal/shop/orders-api:5.1.0-rc.2', { service: { type: 'ClusterIP', ports: '8080/TCP' }, host: 'orders.dev.acme.internal' }),
  A('team-api', 'orders-db', 'statefulset', 1, 'docker.io/bitnami/postgresql:17.6.0', { pvcGi: 10, chart: ['postgresql', '16.7.27', '17.6.0'] }),
  A('team-web', 'storefront', 'deployment', 1, 'harbor.acme.internal/shop/storefront:4.13.0-beta.1', { service: { type: 'ClusterIP', ports: '8080/TCP' }, host: 'shop.dev.acme.internal' }),
  A('preview-pr-142', 'storefront', 'deployment', 2, 'harbor.acme.internal/shop/storefront:pr-142', { trouble: { index: 1, reason: 'Unschedulable' }, cpuReq: '3', memReq: '6Gi' }),
]

const CI_NODES: DemoK8sNode[] = [
  N('gitlab-runner-01', 'control-plane', '10.10.40.11', 4, 12, 37, 54, { vmid: 168, pveNode: 'pve-node-08' }),
  N('gitlab-runner-02', 'worker', '10.10.40.12', 2, 1, 71, 78, { vmid: 169, pveNode: 'pve-node-11' }),
]

const KUBEADM_SYSTEM: DemoK8sApp[] = [
  A('kube-system', 'coredns', 'deployment', 2, 'registry.k8s.io/coredns/coredns:v1.12.1', { service: { type: 'ClusterIP', ports: '53/UDP,53/TCP' } }),
  A('kube-system', 'kube-proxy', 'daemonset', 0, 'registry.k8s.io/kube-proxy:v1.35.2'),
  A('calico-system', 'calico-node', 'daemonset', 0, 'quay.io/calico/node:v3.30.2'),
  A('calico-system', 'calico-kube-controllers', 'deployment', 1, 'quay.io/calico/kube-controllers:v3.30.2'),
]

const CI_APPS: DemoK8sApp[] = [
  ...KUBEADM_SYSTEM,
  A('gitlab-runner', 'gitlab-runner', 'deployment', 2, 'registry.gitlab.com/gitlab-org/gitlab-runner:v18.3.0', { chart: ['gitlab-runner', '0.80.0', '18.3.0'] }),
  A('buildkit', 'buildkitd', 'statefulset', 1, 'docker.io/moby/buildkit:v0.24.0', { pvcGi: 30 }),
]

const EDGE_NODES: DemoK8sNode[] = [
  N('edge-lyon-cp-1', 'control-plane', '192.168.50.10', 4, 8, 19, 47),
  N('edge-lyon-w-1', 'worker', '192.168.50.21', 8, 16, 55, 62),
  N('edge-lyon-w-2', 'worker', '192.168.50.22', 8, 16, 76, 93, undefined, { pressure: 'MemoryPressure' }),
]

const TALOS_SYSTEM: DemoK8sApp[] = [
  A('kube-system', 'coredns', 'deployment', 2, 'registry.k8s.io/coredns/coredns:v1.12.1', { service: { type: 'ClusterIP', ports: '53/UDP,53/TCP' } }),
  A('kube-system', 'kube-flannel', 'daemonset', 0, 'ghcr.io/siderolabs/flannel:v0.27.2'),
  A('kube-system', 'kube-proxy', 'daemonset', 0, 'registry.k8s.io/kube-proxy:v1.34.1'),
]

const EDGE_APPS: DemoK8sApp[] = [
  ...TALOS_SYSTEM,
  A('edge-apps', 'sensor-gateway', 'deployment', 3, 'harbor.acme.internal/iot/sensor-gateway:2.4.1', { trouble: { index: 1, reason: 'CrashLoopBackOff', restarts: 23 }, service: { type: 'NodePort', ports: '1883:31883/TCP' } }),
  A('edge-apps', 'video-analytics', 'deployment', 2, 'harbor.acme.internal/iot/video-analytics:7.0.0', { trouble: { index: 1, reason: 'ImagePullBackOff' } }),
  A('edge-apps', 'mqtt-broker', 'statefulset', 1, 'docker.io/eclipse-mosquitto:2.0.22', { pvcGi: 5 }),
]

export const DEMO_K8S_CLUSTERS: DemoK8sCluster[] = [
  {
    id: 'demo-k8s-prod', name: 'prod-rke2', distro: 'rke2', source: 'deployed', version: 'v1.36.6+rke2r1',
    apiServerUrl: 'https://10.10.20.10:6443', connectionId: DEMO_PROD_CONNECTION, healthState: 'healthy', createdDaysAgo: 142,
    nodes: PROD_NODES, apps: PROD_APPS,
    jobs: [
      { namespace: 'reporting', name: 'nightly-export', status: 'Complete', agoMs: 7 * HOUR, image: 'harbor.acme.internal/data/exporter:1.4.0', cron: '0 2 * * *' },
      { namespace: 'shop', name: 'catalog-reindex', status: 'Complete', agoMs: 3 * HOUR, image: 'harbor.acme.internal/shop/catalog-api:5.0.2', cron: '0 */6 * * *' },
    ],
    integrations: { trivy: true, opencost: true, hubble: false, istio: true }, apiCertDays: 287, bricks: { csi: true, metallb: true },
  },
  {
    id: 'demo-k8s-dev', name: 'dev-k3s', distro: 'k3s', source: 'deployed', version: 'v1.36.4+k3s1',
    apiServerUrl: 'https://10.10.30.11:6443', connectionId: DEMO_PROD_CONNECTION, healthState: 'healthy', createdDaysAgo: 61,
    nodes: DEV_NODES, apps: DEV_APPS, jobs: [],
    integrations: { trivy: false, opencost: false, hubble: false, istio: false }, apiCertDays: 304, bricks: { csi: true, metallb: false },
  },
  {
    id: 'demo-k8s-ci', name: 'ci-kubeadm', distro: 'kubeadm', source: 'imported', version: 'v1.35.2',
    apiServerUrl: 'https://10.10.40.11:6443', connectionId: DEMO_PROD_CONNECTION, healthState: 'healthy', createdDaysAgo: 233,
    nodes: CI_NODES, apps: CI_APPS,
    jobs: [{ namespace: 'gitlab-runner', name: 'runner-cache-prune', status: 'Complete', agoMs: 11 * HOUR, image: 'docker.io/library/alpine:3.22', cron: '30 1 * * *' }],
    integrations: { trivy: false, opencost: false, hubble: false, istio: false }, apiCertDays: 41, bricks: { csi: false, metallb: false },
  },
  {
    id: 'demo-k8s-edge', name: 'edge-talos', distro: 'talos', source: 'imported', version: 'v1.34.1',
    apiServerUrl: 'https://192.168.50.10:6443', connectionId: null, healthState: 'degraded', createdDaysAgo: 96,
    nodes: EDGE_NODES, apps: EDGE_APPS,
    jobs: [{ namespace: 'edge-apps', name: 'firmware-sync', status: 'Failed', agoMs: 2 * HOUR, image: 'harbor.acme.internal/iot/firmware-sync:1.2.0' }],
    integrations: { trivy: false, opencost: false, hubble: false, istio: false }, apiCertDays: 12, bricks: { csi: false, metallb: false },
  },
]

export function demoK8sCluster(id: string): DemoK8sCluster | undefined {
  return DEMO_K8S_CLUSTERS.find(c => c.id === id)
}

// ── Derived lists ───────────────────────────────────────────────────────────

const STATIC_CP_PODS: Record<DemoK8sCluster['distro'], string[]> = {
  rke2: ['etcd', 'kube-apiserver', 'kube-controller-manager', 'kube-scheduler', 'kube-proxy', 'cloud-controller-manager'],
  k3s: [],
  kubeadm: ['etcd', 'kube-apiserver', 'kube-controller-manager', 'kube-scheduler'],
  talos: ['kube-apiserver', 'kube-controller-manager', 'kube-scheduler'],
}

function item(c: DemoK8sCluster, kind: string, name: string, namespace: string | undefined, summary: Record<string, string>, ageMs?: number): ResourceListItem {
  const seed = `${c.id}/${kind}/${namespace ?? ''}/${name}`
  const age = ageMs ?? c.createdDaysAgo * DAY - (k8sHash(seed) % (20 * DAY))
  return { kind, ...(namespace ? { namespace } : {}), name, uid: uidOf(seed), createdAt: isoAgo(Math.max(age, 5 * MIN)), summary }
}

export interface DemoPod {
  app?: DemoK8sApp
  /** The job's resource name, for a job's pod. */
  job?: string
  namespace: string
  name: string
  node: string | null
  phase: string
  ready: string
  restarts: number
  reason?: string
  containers: string[]
  ip: string
  image: string
  ageMs: number
}

function containersOf(app: DemoK8sApp): string[] {
  const main = app.name.replace(/^(rke2-|kube-prometheus-stack-)/, '').split('-').slice(-1)[0] || app.name
  return [main, ...(app.sidecars ?? [])]
}

function podIp(c: DemoK8sCluster, seed: string): string {
  const h = k8sHash(seed)
  const base = c.distro === 'k3s' ? '10.42' : c.distro === 'talos' ? '10.244' : c.distro === 'kubeadm' ? '192.168' : '10.42'
  return `${base}.${(h % 200) + 1}.${(h >> 8) % 250 + 2}`
}

/** Every pod of a cluster, derived from its apps, jobs and control plane. */
export function demoPods(c: DemoK8sCluster): DemoPod[] {
  const workers = c.nodes.filter(n => n.role === 'worker')
  const pool = workers.length ? workers : c.nodes
  const pods: DemoPod[] = []
  for (const app of c.apps) {
    const seed = `${c.id}/${app.namespace}/${app.name}`
    const containers = containersOf(app)
    const targets: (DemoK8sNode | null)[] = app.kind === 'daemonset'
      ? c.nodes.filter(n => !app.on || n.role === app.on)
      : Array.from({ length: app.replicas }, (_, i) => pool[(k8sHash(seed) + i) % pool.length])
    const rs = suffix(`${seed}/rs`, 10)
    targets.forEach((node, i) => {
      const name = app.kind === 'statefulset' ? `${app.name}-${i}`
        : app.kind === 'daemonset' ? `${app.name}-${suffix(`${seed}/${node?.name}`, 5)}`
        : `${app.name}-${rs}-${suffix(`${seed}/${i}`, 5)}`
      const t = app.trouble && app.trouble.index === i ? app.trouble : undefined
      const all = containers.length
      let phase = 'Running', ready = `${all}/${all}`, restarts = (k8sHash(`${seed}/${i}/r`) % 7 === 0) ? 1 : 0, reason: string | undefined
      let onNode: string | null = node?.name ?? null
      if (t?.reason === 'CrashLoopBackOff') { ready = `${all - 1}/${all}`; restarts = t.restarts; reason = 'CrashLoopBackOff' }
      if (t?.reason === 'Restarting') { restarts = t.restarts }
      if (t?.reason === 'ImagePullBackOff') { phase = 'Pending'; ready = `0/${all}`; reason = 'ImagePullBackOff' }
      if (t?.reason === 'Unschedulable') { phase = 'Pending'; ready = `0/${all}`; reason = 'Unschedulable'; onNode = null }
      pods.push({
        app, namespace: app.namespace, name, node: onNode, phase, ready, restarts, reason, containers,
        ip: onNode ? podIp(c, `${seed}/${i}`) : '', image: app.image,
        ageMs: t ? 3 * HOUR + (k8sHash(name) % HOUR) : Math.min(c.createdDaysAgo * DAY, (2 + k8sHash(name) % 30) * DAY),
      })
    })
  }
  for (const n of c.nodes.filter(x => x.role === 'control-plane')) {
    for (const s of STATIC_CP_PODS[c.distro]) {
      pods.push({ namespace: 'kube-system', name: `${s}-${n.name}`, node: n.name, phase: 'Running', ready: '1/1', restarts: 0, containers: [s], ip: n.ip, image: `registry.k8s.io/${s}:${c.version.split('+')[0]}`, ageMs: (10 + k8sHash(n.name) % 20) * DAY })
    }
  }
  for (const j of c.jobs) {
    const job = `${j.name}-${suffix(`${c.id}/${j.name}`, 5)}`
    const name = `${job}-${suffix(`${c.id}/${j.name}/pod`, 5)}`
    pods.push({
      job, namespace: j.namespace, name, node: pool[k8sHash(name) % pool.length].name,
      phase: j.status === 'Complete' ? 'Succeeded' : j.status === 'Failed' ? 'Failed' : 'Running',
      ready: j.status === 'Running' ? '1/1' : '0/1', restarts: 0, reason: j.status === 'Failed' ? 'Error' : j.status === 'Complete' ? 'Completed' : undefined,
      containers: [j.name], ip: '', image: j.image, ageMs: j.agoMs,
    })
  }
  return pods
}

function ratioOf(pods: DemoPod[]): string {
  const ready = pods.filter(p => p.phase === 'Running' && p.ready.split('/')[0] === p.ready.split('/')[1]).length
  return `${ready}/${pods.length}`
}

function fmtMem(gib: number): string {
  return `${gib}Gi`
}

/** The list a kind answers, in the summary keys the resources route emits. */
export function demoList(c: DemoK8sCluster, kind: string, namespace?: string): ResourceListItem[] {
  const pods = demoPods(c)
  const inNs = <T extends { namespace?: string }>(xs: T[]) => (namespace ? xs.filter(x => x.namespace === namespace) : xs)
  switch (kind) {
    case 'node':
      return c.nodes.map(n => item(c, 'node', n.name, undefined, {
        ready: n.notReady ? 'False' : 'True', version: c.version, internalIP: n.ip, hostname: n.name,
        roles: n.role === 'control-plane' ? (c.distro === 'talos' || c.distro === 'kubeadm' ? 'control-plane' : 'control-plane,etcd,master') : 'worker',
        unschedulable: 'false', cpuSize: String(n.cores), memSize: fmtMem(n.memGiB), ...(n.pressure ? { pressure: n.pressure } : {}),
      }, c.createdDaysAgo * DAY))
    case 'namespace':
      return demoNamespaces(c).map(ns => item(c, 'namespace', ns, undefined, { phase: 'Active', quotaCpu: '', quotaMemory: '', quotaPods: '' }))
    case 'pod':
      return inNs(pods).map(p => item(c, 'pod', p.name, p.namespace, {
        phase: p.phase, ready: p.ready, restarts: String(p.restarts), node: p.node ?? '', podIP: p.ip, containers: p.containers.join(','),
        ...(p.reason ? { reason: p.reason } : {}),
      }, p.ageMs))
    case 'deployment':
    case 'statefulset':
    case 'daemonset':
      return inNs(c.apps.filter(a => a.kind === kind)).map(a => {
        const own = pods.filter(p => p.app === a)
        const r = ratioOf(own)
        return item(c, kind, a.name, a.namespace, kind === 'deployment' ? { ready: r, upToDate: String(own.length), available: r.split('/')[0] } : { ready: r })
      })
    case 'replicaset':
      return inNs(c.apps.filter(a => a.kind === 'deployment')).map(a => {
        const own = pods.filter(p => p.app === a)
        return item(c, 'replicaset', `${a.name}-${suffix(`${c.id}/${a.namespace}/${a.name}/rs`, 10)}`, a.namespace, { ready: ratioOf(own), owner: `Deployment/${a.name}`, images: a.image })
      })
    case 'job':
      return inNs(c.jobs).map(j => item(c, 'job', `${j.name}-${suffix(`${c.id}/${j.name}`, 5)}`, j.namespace, { completions: j.status === 'Complete' ? '1/1' : '0/1', status: j.status }, j.agoMs))
    case 'cronjob':
      return inNs(c.jobs.filter(j => j.cron)).map(j => item(c, 'cronjob', j.name, j.namespace, { schedule: j.cron!, suspend: 'false', lastSchedule: isoAgo(j.agoMs) }))
    case 'service':
      return inNs(c.apps.filter(a => a.service)).map(a => item(c, 'service', a.name, a.namespace, {
        type: a.service!.type, clusterIP: `10.43.${k8sHash(a.name) % 250}.${(k8sHash(a.namespace) % 250) + 1}`, ports: a.service!.ports,
      }))
    case 'ingress':
      return inNs(c.apps.filter(a => a.host)).map(a => item(c, 'ingress', a.name, a.namespace, { hosts: a.host! }))
    case 'pvc':
      return inNs(c.apps.filter(a => a.pvcGi)).map(a => item(c, 'pvc', `data-${a.name}-0`, a.namespace, { status: 'Bound', storageClass: storageClassOf(c), capacity: `${a.pvcGi}Gi` }))
    case 'pv':
      return c.apps.filter(a => a.pvcGi).map(a => item(c, 'pv', `pvc-${uidOf(`${c.id}/${a.name}/pv`)}`, undefined, {
        status: 'Bound', storageClass: storageClassOf(c), capacity: `${a.pvcGi}Gi`, ...(c.bricks.csi ? { driver: 'csi.proxmox.sinextra.dev' } : {}),
      }))
    case 'storageclass':
      return [item(c, 'storageclass', storageClassOf(c), undefined, {
        provisioner: c.bricks.csi ? 'csi.proxmox.sinextra.dev' : c.distro === 'k3s' ? 'rancher.io/local-path' : 'kubernetes.io/no-provisioner',
        reclaimPolicy: 'Delete', volumeBindingMode: 'WaitForFirstConsumer', allowVolumeExpansion: c.bricks.csi ? 'true' : 'false', default: 'true',
      })]
    case 'configmap':
      return inNs(demoNamespaces(c).map(ns => ({ namespace: ns }))).map(x => item(c, 'configmap', 'kube-root-ca.crt', x.namespace, { keys: 'ca.crt' }))
    case 'secret':
      return inNs(c.apps.filter(a => a.chart)).map(a => item(c, 'secret', `sh.helm.release.v1.${a.chart![0]}.v${1 + (k8sHash(a.name) % 4)}`, a.namespace, { type: 'helm.sh/release.v1', keys: 'release' }))
    case 'serviceaccount':
      return inNs(demoNamespaces(c).map(ns => ({ namespace: ns }))).map(x => item(c, 'serviceaccount', 'default', x.namespace, { automount: 'true' }))
    case 'event':
      return demoEvents(c).filter(e => !namespace || e.object.includes(`${namespace}/`)).map((e, i) => item(c, 'event', `${e.object.replace(/\W+/g, '-')}.${i}`, namespace, {
        type: e.type, reason: e.reason, object: e.object, message: e.message, count: String(e.count), lastSeen: e.lastSeen,
      }))
    default:
      return []
  }
}

export function storageClassOf(c: DemoK8sCluster): string {
  return c.bricks.csi ? 'proxmox-ceph' : c.distro === 'k3s' ? 'local-path' : 'local-storage'
}

export function demoNamespaces(c: DemoK8sCluster): string[] {
  const base = ['default', 'kube-system', 'kube-public', 'kube-node-lease']
  return [...new Set([...base, ...c.apps.map(a => a.namespace), ...c.jobs.map(j => j.namespace)])].sort((a, b) => a.localeCompare(b))
}

// ── Usage ───────────────────────────────────────────────────────────────────

/** A slow wave per node, so the usage moves between two reads without the nodes moving together. */
function wave(seed: string, amplitude: number): number {
  const h = k8sHash(seed)
  const period = (40 + (h % 50)) * MIN
  return amplitude * Math.sin((2 * Math.PI * (Date.now() + (h % period))) / period)
}

export function demoNodeMetrics(c: DemoK8sCluster): NodeUtilization[] {
  return c.nodes.map(n => {
    const cpu = Math.max(2, Math.min(97, n.cpuPct + wave(`${c.id}/${n.name}/cpu`, 6)))
    const mem = Math.max(5, Math.min(97, n.memPct + wave(`${c.id}/${n.name}/mem`, 2)))
    const cpuAllocMilli = n.cores * 1000 - (n.role === 'control-plane' ? 200 : 100)
    const memAllocBytes = Math.round((n.memGiB - 0.3) * 2 ** 30)
    return { name: n.name, cpuUsedMilli: Math.round((cpuAllocMilli * cpu) / 100), cpuAllocMilli, memUsedBytes: Math.round((memAllocBytes * mem) / 100), memAllocBytes }
  })
}

// ── Proxmox VMs behind the nodes ────────────────────────────────────────────

export function demoNodeVms(c: DemoK8sCluster): NodeVm[] {
  return c.nodes.map(n => (n.vm && c.connectionId
    ? { node: n.name, link: c.source === 'deployed' ? 'recorded' : 'name', connectionId: c.connectionId, connectionName: PROD_CONNECTION_NAME, pveNode: n.vm.pveNode, vmid: n.vm.vmid, type: 'qemu' }
    : { node: n.name, link: 'none', reason: 'no_match' }))
}

// ── Events ──────────────────────────────────────────────────────────────────

export function demoEvents(c: DemoK8sCluster): EventItem[] {
  const out: EventItem[] = []
  for (const p of demoPods(c)) {
    if (p.reason === 'CrashLoopBackOff') out.push({ type: 'Warning', reason: 'BackOff', message: `Back-off restarting failed container ${p.containers[0]} in pod ${p.name}_${p.namespace}`, object: `Pod ${p.namespace}/${p.name}`, count: p.restarts * 4, firstSeen: isoAgo(p.ageMs), lastSeen: isoAgo(40_000) })
    if (p.reason === 'ImagePullBackOff') out.push({ type: 'Warning', reason: 'Failed', message: `Failed to pull image "${p.image}": rpc error: code = NotFound desc = manifest unknown`, object: `Pod ${p.namespace}/${p.name}`, count: 38, firstSeen: isoAgo(p.ageMs), lastSeen: isoAgo(70_000) })
    if (p.reason === 'Unschedulable') out.push({ type: 'Warning', reason: 'FailedScheduling', message: `0/${c.nodes.length} nodes are available: ${c.nodes.length} Insufficient cpu. preemption: 0/${c.nodes.length} nodes are available.`, object: `Pod ${p.namespace}/${p.name}`, count: 112, firstSeen: isoAgo(p.ageMs), lastSeen: isoAgo(25_000) })
    if (p.restarts >= 5 && !p.reason) out.push({ type: 'Warning', reason: 'BackOff', message: `Back-off restarting failed container ${p.containers[0]} in pod ${p.name}_${p.namespace}`, object: `Pod ${p.namespace}/${p.name}`, count: p.restarts, firstSeen: isoAgo(p.ageMs), lastSeen: isoAgo(18 * MIN) })
  }
  for (const n of c.nodes.filter(x => x.pressure)) {
    out.push({ type: 'Warning', reason: 'EvictionThresholdMet', message: 'Attempting to reclaim memory', object: `Node ${n.name}`, count: 9, firstSeen: isoAgo(5 * HOUR), lastSeen: isoAgo(4 * MIN) })
  }
  for (const j of c.jobs.filter(x => x.status === 'Failed')) {
    out.push({ type: 'Warning', reason: 'BackoffLimitExceeded', message: 'Job has reached the specified backoff limit', object: `Job ${j.namespace}/${j.name}`, count: 1, firstSeen: isoAgo(j.agoMs), lastSeen: isoAgo(j.agoMs) })
  }
  const app = c.apps.find(a => a.kind === 'deployment' && !a.trouble && a.namespace !== 'kube-system')
  if (app) {
    out.push({ type: 'Normal', reason: 'ScalingReplicaSet', message: `Scaled up replica set ${app.name}-${suffix(`${c.id}/${app.namespace}/${app.name}/rs`, 10)} to ${app.replicas}`, object: `Deployment ${app.namespace}/${app.name}`, count: 1, firstSeen: isoAgo(2 * DAY), lastSeen: isoAgo(2 * DAY) })
    out.push({ type: 'Normal', reason: 'Pulled', message: `Container image "${app.image}" already present on machine`, object: `Pod ${app.namespace}/${app.name}`, count: 3, firstSeen: isoAgo(2 * DAY), lastSeen: isoAgo(2 * DAY) })
  }
  return out
}

// ── Problems ────────────────────────────────────────────────────────────────

/** The issues of a cluster, found by the product's own detection on these lists. */
export function demoIssues(c: DemoK8sCluster): Issue[] {
  return detectIssues({
    nodes: demoList(c, 'node'), pods: demoList(c, 'pod'), deployments: demoList(c, 'deployment'),
    statefulsets: demoList(c, 'statefulset'), daemonsets: demoList(c, 'daemonset'), jobs: demoList(c, 'job'), pvcs: demoList(c, 'pvc'),
  })
}

/**
 * The fleet sweep's problems: a workload and its failing pods make one
 * problem (the pods counted on it), as the orchestrator groups them; a
 * certificate close to expiry is one too.
 */
export function demoFleetProblems(): FleetProblem[] {
  const out: FleetProblem[] = []
  for (const c of DEMO_K8S_CLUSTERS) {
    const issues = demoIssues(c)
    const pods = demoPods(c)
    const byKey = new Map<string, FleetProblem>()
    for (const i of issues) {
      const pod = i.kind === 'pod' ? pods.find(p => p.name === i.item.name && p.namespace === i.item.namespace) : undefined
      const owner = pod?.app && pod.app.kind !== 'daemonset' ? pod.app : undefined
      const kind = owner ? owner.kind : pod?.job ? 'job' : i.kind
      const name = owner ? owner.name : pod?.job ?? i.item.name
      const namespace = owner ? owner.namespace : i.item.namespace
      const key = `${kind}/${namespace ?? ''}/${name}`
      const seen = 3 * HOUR + (k8sHash(key) % (6 * HOUR))
      const prev = byKey.get(key)
      if (prev) {
        // The pod's cause says why the workload lacks a replica: it leads, unless graver.
        const leads = i.kind === 'pod' && !pod?.job && (i.severity === 'critical' || prev.severity !== 'critical')
        if (!prev.reasons.includes(i.reason)) prev.reasons[leads ? 'unshift' : 'push'](i.reason)
        if (i.kind === 'pod') { prev.pods += 1; prev.samplePod ??= i.item.name }
        if (leads) { prev.severity = i.severity === 'critical' ? 'critical' : prev.severity; prev.reason = i.reason }
        continue
      }
      byKey.set(key, {
        clusterId: c.id, clusterName: c.name, key, kind, ...(namespace ? { namespace } : {}), name,
        reason: i.reason, reasons: [i.reason], ...(i.detail ? { detail: i.detail } : {}), severity: i.severity,
        pods: i.kind === 'pod' ? 1 : 0, ...(i.kind === 'pod' ? { samplePod: i.item.name } : {}),
        firstSeen: isoAgo(seen), lastSeen: isoAgo(45_000), alerted: i.severity === 'critical',
      })
    }
    out.push(...byKey.values())
    if (c.apiCertDays <= 30) {
      out.push({
        clusterId: c.id, clusterName: c.name, key: 'cert//apiserver', kind: 'cert', name: 'apiserver', reason: 'certExpiring', reasons: ['certExpiring'],
        detail: String(c.apiCertDays), severity: 'warning', pods: 0, firstSeen: isoAgo(16 * DAY), lastSeen: isoAgo(45_000), alerted: false,
      })
    }
  }
  return out
}

export function demoFleetSummary(): FleetClusterSummary[] {
  const problems = demoFleetProblems()
  return DEMO_K8S_CLUSTERS.map(c => ({
    clusterId: c.id, clusterName: c.name,
    critical: problems.filter(p => p.clusterId === c.id && p.severity === 'critical').length,
    warning: problems.filter(p => p.clusterId === c.id && p.severity === 'warning').length,
    sweptAt: isoAgo(50_000), ok: true, truncated: [],
  }))
}
