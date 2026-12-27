/**
 * Kubernetes demo: every read of the Kubernetes page and of a cluster's
 * explorer, answered from the fleet of lib/demo/k8s/fleet.ts in the shape the
 * screens read (see the consumer-shape test). Actions fall through to the
 * demo's "disabled in demo mode" answer, except the reads made through POST.
 */

import type { DemoMockMap } from './index'
import type { NodeBackupsReport } from '@/lib/k8s/server/nodeBackups'
import type { HelmReleaseRow } from '@/lib/k8s/server/helm'
import type { RegistryPublic } from '@/lib/k8s/registries/types'
import type { BackupTargetListItem } from '@/lib/backups/targets'
import type { ContainerInfo, ResourceDetail } from '@/lib/k8s/types'
import type { K8sTopologyData, K8sTopologyEdge, K8sTopologyResource } from '@/lib/k8s/topologyTypes'
import type { GitOpsDetail, GitOpsRow } from '@/lib/k8s/gitops/model'
import type { VulnDetail, VulnRow } from '@/lib/k8s/vulnerabilities/model'
import type { CostReport, CostRow } from '@/lib/k8s/costs/model'
import type { TrafficEdge, TrafficNode, TrafficReport } from '@/lib/k8s/traffic/model'
import { suggestPolicy } from '@/lib/k8s/traffic/suggest'
import type { TimelineEntry } from '@/lib/k8s/server/timeline'
import { buildApplications } from '@/lib/k8s/applications/model'
import { demoAccess } from '../k8s/access'
import { demoNetwork } from '../k8s/network'
import { demoRelay, demoRelaySessions } from '../k8s/relay'
import { K8S_CHECK_IDS, runK8sAudit } from '@/lib/k8s/audit/checks'
import { CHECK_REFERENCES } from '@/lib/k8s/audit/references'
import type { AuditNamespace, AuditWorkload, ClusterInventory } from '@/lib/k8s/audit/inventory'
import { computeScore } from '@/lib/compliance/hardening'
import { K8S_FRAMEWORKS, getK8sCrosswalk } from '@/lib/compliance/frameworks'
import { assessFramework } from '@/lib/compliance/frameworkAssessment'
import {
  DEMO_K8S_CLUSTERS, DEMO_PROD_CONNECTION, demoEvents, demoFleetProblems, demoFleetSummary, demoK8sCluster, demoList,
  demoNamespaces, demoNodeMetrics, demoNodeVms, demoPods, isoAgo, k8sHash, storageClassOf, uidOf,
  type DemoK8sApp, type DemoK8sCluster,
} from '../k8s/fleet'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

// ── Clusters ────────────────────────────────────────────────────────────────

function clusterRow(c: DemoK8sCluster) {
  const ready = c.nodes.filter(n => !n.notReady).length
  return {
    id: c.id, name: c.name, distro: c.distro, source: c.source, apiServerUrl: c.apiServerUrl, version: c.version,
    healthState: c.healthState, healthDetail: { nodesReady: ready, nodesTotal: c.nodes.length },
    lastHealthAt: isoAgo(40_000), proxmoxConnectionId: c.connectionId,
    createdAt: isoAgo(c.createdDaysAgo * DAY), updatedAt: isoAgo(40_000),
  }
}

function clusterDetail(c: DemoK8sCluster) {
  const row = clusterRow(c)
  return { cluster: row, health: { state: c.healthState, version: c.version, nodesReady: row.healthDetail.nodesReady, nodesTotal: row.healthDetail.nodesTotal } }
}

// ── Resources ───────────────────────────────────────────────────────────────

function containerInfo(name: string, image: string, opts: { ready: boolean; restarts: number; reason?: string; app?: DemoK8sApp; main: boolean }): ContainerInfo {
  const waiting = opts.reason === 'CrashLoopBackOff' || opts.reason === 'ImagePullBackOff'
  return {
    name, image: opts.main ? image : sidecarImage(name), ready: opts.ready, restartCount: opts.main ? opts.restarts : 0,
    state: waiting && opts.main ? 'waiting' : opts.ready ? 'running' : 'waiting',
    ...(waiting && opts.main ? { waiting: { reason: opts.reason!, message: opts.reason === 'ImagePullBackOff' ? `Back-off pulling image "${image}"` : `back-off 5m0s restarting failed container=${name}` } } : {}),
    ...(opts.main && opts.restarts > 0 ? { lastExit: { reason: opts.reason === 'CrashLoopBackOff' ? 'Error' : 'OOMKilled', exitCode: opts.reason === 'CrashLoopBackOff' ? 1 : 137, finishedAt: isoAgo(6 * MIN) } } : {}),
    ...(opts.main && opts.app?.service ? { ports: opts.app.service.ports.split(',').map(p => p.replace(/^\d+:/, '').replace(/^(\d+):\d+/, '$1')) } : {}),
    ...(opts.main && opts.app?.cpuReq ? { requests: { cpu: opts.app.cpuReq, memory: opts.app.memReq ?? '256Mi' }, limits: { memory: opts.app.memReq ?? '256Mi' } } : {}),
  }
}

function sidecarImage(name: string): string {
  if (name === 'istio-proxy') return 'docker.io/istio/proxyv2:1.27.1'
  if (name.startsWith('csi-')) return `registry.k8s.io/sig-storage/${name}:v4.9.0`
  return `docker.io/library/${name}:latest`
}

function yamlOf(kind: string, name: string, namespace: string | undefined, spec: string): string {
  const api = kind === 'deployment' || kind === 'statefulset' || kind === 'daemonset' || kind === 'replicaset' ? 'apps/v1' : kind === 'job' || kind === 'cronjob' ? 'batch/v1' : 'v1'
  const Kind = kind === 'pvc' ? 'PersistentVolumeClaim' : kind === 'pv' ? 'PersistentVolume' : kind.charAt(0).toUpperCase() + kind.slice(1)
  return `apiVersion: ${api}\nkind: ${Kind}\nmetadata:\n  name: ${name}\n${namespace ? `  namespace: ${namespace}\n` : ''}${spec}`
}

function resourceDetail(c: DemoK8sCluster, kind: string, name: string, namespace?: string): ResourceDetail | null {
  const it = demoList(c, kind, namespace).find(x => x.name === name)
  if (!it) return null
  const base: ResourceDetail = {
    ref: { kind, ...(namespace ? { namespace } : {}), name, uid: it.uid }, createdAt: it.createdAt,
    labels: {}, annotations: {}, summary: it.summary, yaml: '',
  }
  if (kind === 'pod') {
    const p = demoPods(c).find(x => x.name === name && x.namespace === namespace)!
    const readyNow = Number(p.ready.split('/')[0])
    const app = p.app
    base.labels = app ? { 'app.kubernetes.io/name': app.name, ...(app.chart ? { 'app.kubernetes.io/managed-by': 'Helm' } : {}) } : { component: p.containers[0], tier: 'control-plane' }
    base.containers = p.containers.map((cn, i) => containerInfo(cn, p.image, { ready: i < readyNow || (i > 0 && p.phase === 'Running'), restarts: p.restarts, reason: p.reason, app, main: i === 0 }))
    if (app) base.owners = [{ kind: app.kind === 'deployment' ? 'ReplicaSet' : app.kind === 'statefulset' ? 'StatefulSet' : 'DaemonSet', name: app.kind === 'deployment' ? p.name.split('-').slice(0, -1).join('-') : app.name }]
    base.sections = [{ title: 'info', rows: [{ label: 'Node', value: p.node ?? '-' }, { label: 'QoS class', value: app?.cpuReq ? 'Burstable' : 'BestEffort' }, { label: 'Service account', value: 'default' }] }]
    base.yaml = yamlOf('pod', name, namespace, `spec:\n  nodeName: ${p.node ?? ''}\n  containers:\n${p.containers.map((cn, i) => `  - name: ${cn}\n    image: ${i === 0 ? p.image : sidecarImage(cn)}\n`).join('')}status:\n  phase: ${p.phase}\n  podIP: ${p.ip}\n`)
    return base
  }
  if (kind === 'deployment' || kind === 'statefulset' || kind === 'daemonset') {
    const app = c.apps.find(a => a.kind === kind && a.name === name && a.namespace === namespace)!
    const pods = demoPods(c).filter(p => p.app === app)
    base.labels = { 'app.kubernetes.io/name': app.name, ...(app.chart ? { 'app.kubernetes.io/managed-by': 'Helm', 'helm.sh/chart': `${app.chart[0]}-${app.chart[1]}` } : {}) }
    base.containers = [containerInfo(pods[0]?.containers[0] ?? app.name, app.image, { ready: true, restarts: 0, app, main: true }), ...(app.sidecars ?? []).map(s => containerInfo(s, app.image, { ready: true, restarts: 0, main: false }))]
    base.pods = pods.map(p => ({ name: p.name, namespace: p.namespace, uid: uidOf(`${c.id}/pod/${p.namespace}/${p.name}`), phase: p.phase, ready: p.ready, restarts: p.restarts, ...(p.reason ? { reason: p.reason } : {}) }))
    base.yaml = yamlOf(kind, name, namespace, `spec:\n${kind === 'daemonset' ? '' : `  replicas: ${app.replicas}\n`}  selector:\n    matchLabels:\n      app.kubernetes.io/name: ${app.name}\n  template:\n    spec:\n      containers:\n      - name: ${base.containers[0].name}\n        image: ${app.image}\n`)
    return base
  }
  if (kind === 'node') {
    const n = c.nodes.find(x => x.name === name)!
    base.labels = { 'kubernetes.io/hostname': n.name, 'kubernetes.io/os': 'linux', ...(n.role === 'control-plane' ? { 'node-role.kubernetes.io/control-plane': 'true' } : { 'node-role.kubernetes.io/worker': 'true' }) }
    base.sections = [
      { title: 'info', rows: [{ label: 'OS image', value: c.distro === 'talos' ? 'Talos (v1.11.2)' : 'Ubuntu 24.04.3 LTS' }, { label: 'Kernel', value: c.distro === 'talos' ? '6.12.48-talos' : '6.8.0-79-generic' }, { label: 'Container runtime', value: 'containerd://2.1.4' }, { label: 'Kubelet', value: c.version }] },
      { title: 'capacity', rows: [{ label: 'CPU', value: String(n.cores) }, { label: 'Memory', value: `${n.memGiB}Gi` }, { label: 'Pods', value: '110' }] },
    ]
    base.yaml = yamlOf('node', name, undefined, `spec:\n  podCIDR: 10.42.${k8sHash(n.name) % 200}.0/24\nstatus:\n  addresses:\n  - type: InternalIP\n    address: ${n.ip}\n`)
    return base
  }
  base.yaml = yamlOf(kind, name, namespace, `spec: {}\n`)
  return base
}

function podLogs(c: DemoK8sCluster, namespace: string, pod: string): string {
  const p = demoPods(c).find(x => x.name === pod && x.namespace === namespace)
  const t0 = Date.now() - 20 * MIN
  const at = (i: number) => new Date(t0 + i * 37_000).toISOString()
  if (p?.reason === 'CrashLoopBackOff') {
    return [`${at(0)} INFO  starting ${p.containers[0]} 2.4.1`, `${at(1)} INFO  connecting to broker mqtt-broker.edge-apps.svc:1883`, `${at(2)} ERROR dial tcp 10.96.14.2:1883: connect: connection refused`, `${at(3)} FATAL broker unreachable after 5 attempts, exiting`].join('\n')
  }
  if (p?.restarts && p.restarts >= 5) {
    return [`${at(0)} INFO  reporting-batch 0.9.7 starting`, `${at(1)} INFO  loading 1 284 551 rows from warehouse`, `${at(2)} WARN  heap usage at 91%`, `${at(3)} ERROR java.lang.OutOfMemoryError: Java heap space`].join('\n')
  }
  return Array.from({ length: 24 }, (_, i) => `${at(i)} INFO  ${['GET /healthz 200 1ms', 'GET /api/v1/items 200 14ms', 'POST /api/v1/cart 201 22ms', 'GET /metrics 200 3ms'][(i + k8sHash(pod)) % 4]}`).join('\n')
}

// ── Overview helpers ────────────────────────────────────────────────────────

function certificates(c: DemoK8sCluster) {
  const year = 365 * DAY
  return {
    certificates: [
      { id: 'apiserver', subject: `CN=kube-apiserver`, notAfter: new Date(Date.now() + c.apiCertDays * DAY).toISOString() },
      { id: 'ca', subject: `CN=${c.distro === 'rke2' ? 'rke2-server-ca' : c.distro === 'k3s' ? 'k3s-server-ca' : 'kubernetes'}`, notAfter: new Date(Date.now() + 9 * year).toISOString() },
      { id: 'client', subject: 'CN=proxcenter,O=system:masters', notAfter: new Date(Date.now() + (c.apiCertDays + 30) * DAY).toISOString() },
    ],
  }
}

function topPods(c: DemoK8sCluster) {
  const running = demoPods(c).filter(p => p.phase === 'Running' && p.app)
  const score = (p: (typeof running)[number], k: string) => (k8sHash(`${p.name}/${k}`) % 1000) / 1000 * (p.app?.cpuReq ? 3 : 1)
  const cpu = [...running].sort((a, b) => score(b, 'cpu') - score(a, 'cpu')).slice(0, 10).map(p => ({ namespace: p.namespace, pod: p.name, value: Math.round(20 + score(p, 'cpu') * 250) / 1000 }))
  const memory = [...running].sort((a, b) => score(b, 'mem') - score(a, 'mem')).slice(0, 10).map(p => ({ namespace: p.namespace, pod: p.name, value: Math.round((60 + score(p, 'mem') * 700) * 2 ** 20) }))
  return { cpu: cpu.sort((a, b) => b.value - a.value), memory: memory.sort((a, b) => b.value - a.value) }
}

/** What the deployment form offers on a demo cluster: its classes and, for a namespace, objects to pick from. */
function deployOptions(c: DemoK8sCluster, namespace: string | null) {
  return {
    storageClasses: [{ name: 'proxmox-ceph', isDefault: true, provisioner: 'csi.proxmox.sinextra.dev', proxmox: true }],
    ingressClasses: [{ name: c.distro === 'rke2' ? 'nginx' : 'traefik', isDefault: true }],
    loadBalancer: true,
    serviceTypes: ['ClusterIP', 'NodePort', 'LoadBalancer'],
    namespace: namespace ? {
      name: namespace,
      configMaps: [{ name: 'app-config', keys: ['LOG_LEVEL', 'REGION'] }],
      secrets: [{ name: 'app-credentials', keys: ['password', 'username'] }],
      pullSecrets: ['registry-credentials'],
      tlsSecrets: ['wildcard-tls'],
      quotas: [],
      truncated: false,
    } : null,
  }
}

function infra(c: DemoK8sCluster) {
  const proxmox = c.connectionId !== null
  return {
    bricks: [
      ...(c.bricks.csi ? [{ brick: 'csi', status: 'installed', version: '0.5.17', error: null, options: { storages: ['ceph-vm'] } }] : []),
      ...(c.bricks.metallb ? [{ brick: 'metallb', status: 'installed', version: '0.16.2', error: null, options: { range: '10.10.20.240-10.10.20.250' } }] : []),
    ],
    detection: { csi: c.bricks.csi ? 'proxcenter' : 'absent', metallb: c.bricks.metallb ? 'proxcenter' : 'absent', defaultClass: storageClassOf(c), serviceLb: c.distro === 'k3s', otherLb: null },
    identity: c.bricks.csi ? { managed: true, pveUser: `pxc-csi-${c.name}@pve` } : null,
    eligibility: { vdcTenant: false, connectionId: proxmox ? c.connectionId : null, unlinked: proxmox ? [] : c.nodes.map(n => n.name), severalConnections: false },
    versions: { csi: '0.5.17', metallb: '0.16.2' },
    drift: c.bricks.csi ? { acl: false, labels: false } : null,
    subnetHint: proxmox ? `${c.nodes[0].ip.split('.').slice(0, 3).join('.')}.0/24` : null,
  }
}

function workers(c: DemoK8sCluster) {
  if (c.source !== 'deployed') return null
  const spec = (n: DemoK8sCluster['nodes'][number]) => ({ name: n.name, ip: n.ip, vmid: n.vm?.vmid ?? 0, cores: n.cores, memory: n.memGiB * 1024, disk: 40, pveNode: n.vm?.pveNode })
  return {
    status: 'completed', phase: 'done', progress: 100, error: null, upgrade: null,
    layout: {
      controlPlane: c.nodes.filter(n => n.role === 'control-plane').map(spec), workers: c.nodes.filter(n => n.role === 'worker').map(spec),
      gateway: `${c.nodes[0].ip.split('.').slice(0, 3).join('.')}.1`, subnetPrefix: 24, workerCores: 4, workerMemory: 8192, workerDisk: 40,
      changeable: true, version: c.version, upgradable: true, connectionId: c.connectionId ?? undefined, pveNode: c.nodes[0].vm?.pveNode,
      imageDatastore: 'local', vmDatastore: 'ceph-vm', snippetDatastore: 'local', bridge: 'vmbr0',
    },
  }
}

function nodeBackups(c: DemoK8sCluster): NodeBackupsReport & { csiVolumes: number } {
  return {
    pending: false, excludeTag: 'no-backup', csiVolumes: c.apps.filter(a => a.pvcGi).length,
    nodes: demoNodeVms(c).map(v => (v.link === 'none' || !v.vmid
      ? { node: v.node, vm: null, unmatched: v.reason ?? 'no_match', coverage: null, latest: null }
      : {
        node: v.node,
        vm: { connectionId: v.connectionId!, connectionName: v.connectionName ?? '', pveNode: v.pveNode!, vmid: v.vmid, name: v.node, type: 'qemu', status: 'running' },
        coverage: { covered: true, jobIds: ['backup-daily-prod'] },
        latest: { at: isoAgo((4 + (v.vmid % 5)) * HOUR), pbs: 'PBS Master', verified: true },
      })),
  }
}

const S3_TARGET = {
  id: 'demo-s3-backups', name: 'Ceph RGW backups', endpoint: 's3.acme.internal', bucket: 'k8s-backups', region: 'eu-west-1', folder: '',
  insecure: false, skipTlsVerify: false, accessKey: 'PXCDEMOACCESSKEY', createdAt: isoAgo(90 * DAY), updatedAt: isoAgo(90 * DAY),
}

function etcd(c: DemoK8sCluster) {
  const defaults = { scheduleCron: '0 */12 * * *', retention: 5, s3Retention: 14 }
  const schedules = ['0 */6 * * *', '0 */12 * * *', '0 0 * * *']
  if (c.source !== 'deployed') return { supported: false, reason: 'imported', distro: c.distro, defaults, schedules, canManage: true, canRestore: true }
  const servers = c.nodes.filter(n => n.role === 'control-plane')
  const snaps = Array.from({ length: 5 }, (_, i) => i).flatMap(i => {
    const at = Date.now() - (i * 12 + 3) * HOUR
    const stamp = Math.floor(at / 1000)
    return [
      ...servers.map(s => ({ id: `etcd-snapshot-${s.name}-${stamp}-local`, name: `etcd-snapshot-${s.name}-${stamp}`, node: s.name, location: 'local' as const, size: 31_457_280 + (k8sHash(`${s.name}${i}`) % 2_000_000), createdAt: new Date(at).toISOString(), ready: true, error: null })),
      ...(c.id === 'demo-k8s-prod' ? [{ id: `etcd-snapshot-${servers[0].name}-${stamp}-s3`, name: `etcd-snapshot-${servers[0].name}-${stamp}`, node: servers[0].name, location: 's3' as const, size: 31_500_000, createdAt: new Date(at + 40_000).toISOString(), ready: true, error: null }] : []),
    ]
  })
  return {
    supported: true, distro: c.distro, defaults, schedules, canManage: true, canRestore: true, canDelete: true,
    settings: { scheduleCron: '0 */12 * * *', retention: 5, s3Retention: 14, target: c.id === 'demo-k8s-prod' ? S3_TARGET : null, updatedAt: isoAgo(30 * DAY) },
    operation: null, busy: false, firstServer: servers[0]?.name ?? null, snapshots: snaps, snapshotsError: null,
  }
}

function velero(c: DemoK8sCluster) {
  if (c.id !== 'demo-k8s-prod') {
    return { present: 'absent', ready: false, version: null, location: null, settings: null, backups: null, schedules: null, restores: null, namespaces: demoNamespaces(c), canManage: true, canChooseStorage: true, canRestore: true, canDelete: true }
  }
  const backups = [
    ...Array.from({ length: 7 }, (_, i) => ({ name: `daily-apps-${new Date(Date.now() - i * DAY).toISOString().slice(0, 10).replace(/-/g, '')}020000`, phase: 'Completed', namespaces: ['shop', 'payments'], startedAt: isoAgo(i * DAY + 6 * HOUR), completedAt: isoAgo(i * DAY + 6 * HOUR - 4 * MIN), expiresAt: new Date(Date.now() + (30 - i) * DAY).toISOString(), errors: 0, warnings: i === 3 ? 2 : 0, itemsDone: 412, itemsTotal: 412, schedule: 'daily-apps' })),
    { name: 'before-shop-5-0', phase: 'Completed', namespaces: ['shop'], startedAt: isoAgo(9 * DAY), completedAt: isoAgo(9 * DAY - 3 * MIN), expiresAt: new Date(Date.now() + 81 * DAY).toISOString(), errors: 0, warnings: 0, itemsDone: 188, itemsTotal: 188, schedule: null },
  ]
  return {
    present: 'proxcenter', ready: true, version: 'v1.17.0', location: { phase: 'Available', message: null },
    settings: { status: 'installed', operationId: null, error: null, target: S3_TARGET, updatedAt: isoAgo(40 * DAY) },
    backups,
    schedules: [
      { name: 'daily-apps', cron: '0 2 * * *', namespaces: ['shop', 'payments'], ttlHours: 720, paused: false, lastBackup: backups[0].startedAt },
      { name: 'weekly-monitoring', cron: '0 3 * * 0', namespaces: ['monitoring'], ttlHours: 2160, paused: false, lastBackup: isoAgo(4 * DAY) },
    ],
    restores: [{ name: 'restore-shop-staging-check', backup: backups[2].name, phase: 'Completed', namespaces: ['shop'], mapping: { shop: 'shop-restore-check' }, startedAt: isoAgo(2 * DAY), completedAt: isoAgo(2 * DAY - 5 * MIN), errors: 0, warnings: 0 }],
    namespaces: demoNamespaces(c), canManage: true, canChooseStorage: true, canRestore: true, canDelete: true,
  }
}

// ── Topology ────────────────────────────────────────────────────────────────

function topology(c: DemoK8sCluster, ns: string): K8sTopologyData {
  const all = ns === 'all' || !ns
  const apps = c.apps.filter(a => (all ? a.namespace !== 'kube-system' : a.namespace === ns))
  const pods = demoPods(c)
  const resources: K8sTopologyResource[] = []
  const edges: K8sTopologyEdge[] = []
  const rid = (kind: string, a: DemoK8sApp) => `${kind}:${a.namespace}/${a.name}`
  for (const a of apps) {
    const own = pods.filter(p => p.app === a)
    const healthy = own.filter(p => p.phase === 'Running' && !p.reason && p.restarts < 5).length
    const w = rid(a.kind, a)
    resources.push({ id: w, uid: uidOf(`${c.id}/${w}`), kind: a.kind, name: a.name, namespace: a.namespace, groupKey: a.namespace, subline: a.image.split('/').pop(), healthy: healthy === own.length, ...(healthy < own.length ? { reason: own.find(p => p.reason)?.reason ?? 'Restarting' } : {}), detailRef: { kind: a.kind, namespace: a.namespace, name: a.name }, podCount: own.length, healthyCount: healthy, nodePlacement: [...new Set(own.map(p => p.node).filter((n): n is string => !!n))], restarts: own.reduce((t, p) => t + p.restarts, 0) })
    const pg = `podGroup:${a.namespace}/${a.name}`
    resources.push({ id: pg, uid: uidOf(`${c.id}/${pg}`), kind: 'podGroup', name: `${own.length} pods`, namespace: a.namespace, groupKey: a.namespace, healthy: healthy === own.length, synthetic: true, podCount: own.length, healthyCount: healthy })
    edges.push({ source: w, target: pg, rel: 'owns' })
    if (a.service) {
      const sv = rid('service', a)
      resources.push({ id: sv, uid: uidOf(`${c.id}/${sv}`), kind: 'service', name: a.name, namespace: a.namespace, groupKey: a.namespace, subline: `${a.service.type} ${a.service.ports}`, healthy: true, detailRef: { kind: 'service', namespace: a.namespace, name: a.name } })
      edges.push({ source: sv, target: w, rel: 'selects' })
      if (a.host) {
        const ing = rid('ingress', a)
        resources.push({ id: ing, uid: uidOf(`${c.id}/${ing}`), kind: 'ingress', name: a.name, namespace: a.namespace, groupKey: a.namespace, subline: a.host, healthy: true, detailRef: { kind: 'ingress', namespace: a.namespace, name: a.name } })
        edges.push({ source: ing, target: sv, rel: 'routes' })
      }
    }
    if (a.pvcGi) {
      const pvc = `pvc:${a.namespace}/data-${a.name}-0`
      resources.push({ id: pvc, uid: uidOf(`${c.id}/${pvc}`), kind: 'pvc', name: `data-${a.name}-0`, namespace: a.namespace, groupKey: a.namespace, subline: `${a.pvcGi}Gi ${storageClassOf(c)}`, healthy: true, detailRef: { kind: 'pvc', namespace: a.namespace, name: `data-${a.name}-0` } })
      edges.push({ source: w, target: pvc, rel: 'mounts' })
      const pv = `pv:pvc-${uidOf(`${c.id}/${a.name}/pv`)}`
      resources.push({ id: pv, uid: uidOf(`${c.id}/${pv}`), kind: 'pv', name: pv.slice(3), groupKey: a.namespace, healthy: true, ...(c.bricks.csi ? { storage: { driver: 'csi.proxmox.sinextra.dev', proxmox: { region: 'Production Cluster', node: c.nodes.find(n => n.role === 'worker')?.vm?.pveNode ?? '', storage: 'ceph-vm' } } } : {}) })
      edges.push({ source: pvc, target: pv, rel: 'claims' })
    }
  }
  const namespaces = [...new Set(apps.map(a => a.namespace))]
  const hostsBy = new Map<string, string>()
  for (const n of c.nodes) if (n.vm) hostsBy.set(n.vm.pveNode, `host:${n.vm.pveNode}`)
  const vms = demoNodeVms(c)
  return {
    namespaceMode: all ? 'all' : 'single', namespace: all ? null : ns,
    groups: namespaces.map(n => ({ key: n, label: n, namespace: n, count: resources.filter(r => r.groupKey === n).length })),
    resources, edges,
    infra: {
      bridgeStatus: c.connectionId ? 'enabled' : 'disabled_no_visibility', external: !c.connectionId,
      hosts: [...hostsBy.entries()].map(([name, hid]) => ({ id: hid, hostName: name, clusterName: 'Production Cluster', connectionId: c.connectionId ?? undefined })),
      k8sNodes: c.nodes.map(n => {
        const v = vms.find(x => x.node === n.name)
        return {
          uid: uidOf(`${c.id}/node/${n.name}`), id: `node:${n.name}`, name: n.name, ready: !n.notReady, version: c.version, internalIP: n.ip,
          hostId: n.vm ? `host:${n.vm.pveNode}` : '', detailRef: { kind: 'node', name: n.name },
          ...(v?.vmid ? { match: { key: c.source === 'deployed' ? 'authoritative' as const : 'name' as const, vmid: v.vmid, vmName: n.name, confidence: 'high' as const } } : { unmatchedReason: 'none' as const }),
        }
      }),
    },
    meta: {
      truncated: false, perKind: {},
      correlation: { bridgeStatus: c.connectionId ? 'enabled' : 'disabled_no_visibility', attempted: c.nodes.length, matched: vms.filter(v => v.vmid).length, byKey: {}, unmapped: vms.filter(v => !v.vmid).length, ambiguous: 0, skippedOutOfScope: 0, vmScanCapped: false, configFetchFailed: 0 },
    },
  }
}

// ── Applications, GitOps ────────────────────────────────────────────────────

/** The cluster's workloads as the API would list them, for the product's own grouping. */
function rawWorkloads(c: DemoK8sCluster) {
  const pods = demoPods(c)
  const raw = (a: DemoK8sApp) => {
    const own = pods.filter(p => p.app === a)
    const ready = own.filter(p => p.phase === 'Running' && p.ready.split('/')[0] === p.ready.split('/')[1]).length
    const tag = a.image.split(':').pop()
    const argo = c.id === 'demo-k8s-prod' && (a.namespace === 'shop' || a.namespace === 'payments') && !a.chart
    const labels: Record<string, string> = { 'app.kubernetes.io/name': a.name, 'app.kubernetes.io/version': tag ?? '', ...(argo ? { 'argocd.argoproj.io/instance': a.namespace } : {}) }
    const annotations: Record<string, string> = a.chart ? { 'meta.helm.sh/release-name': a.chart[0], 'meta.helm.sh/release-namespace': a.namespace } : {}
    return {
      metadata: { name: a.name, namespace: a.namespace, uid: uidOf(`${c.id}/${a.kind}/${a.namespace}/${a.name}`), labels, annotations },
      spec: { replicas: a.replicas, selector: { matchLabels: { 'app.kubernetes.io/name': a.name } }, template: { metadata: { labels: { 'app.kubernetes.io/name': a.name } }, spec: { containers: [{ name: a.name, image: a.image }] } } },
      status: a.kind === 'daemonset' ? { numberReady: ready, desiredNumberScheduled: own.length } : { readyReplicas: ready, replicas: own.length },
    }
  }
  const apps = c.apps
  return {
    deployments: apps.filter(a => a.kind === 'deployment').map(raw), statefulsets: apps.filter(a => a.kind === 'statefulset').map(raw),
    daemonsets: apps.filter(a => a.kind === 'daemonset').map(raw), cronjobs: [], jobs: [],
    services: apps.filter(a => a.service).map(a => ({ metadata: { name: a.name, namespace: a.namespace }, spec: { selector: { 'app.kubernetes.io/name': a.name } } })),
  }
}

function gitopsRows(c: DemoK8sCluster): GitOpsRow[] {
  if (c.id !== 'demo-k8s-prod') return []
  const row = (name: string, path: string, rev: string, health: GitOpsRow['health'], sync: GitOpsRow['sync']): GitOpsRow => ({
    tool: 'argocd', kind: 'Application', namespace: 'argocd', name, sync, health, suspended: false, autoSync: true, source: 'https://gitlab.acme.internal/platform/deploy.git',
    path, targetRevision: 'main', revision: rev, destination: 'in-cluster', targetNamespace: name, updatedAt: isoAgo((2 + (k8sHash(name) % 30)) * HOUR), actions: ['sync', 'suspend'],
  } as GitOpsRow)
  return [
    row('shop', 'apps/shop/overlays/prod', '8f3c2a1', 'healthy', 'synced'),
    row('payments', 'apps/payments/overlays/prod', '8f3c2a1', 'healthy', 'synced'),
    row('monitoring', 'platform/monitoring', 'c41d9e7', 'healthy', 'synced'),
    row('reporting', 'apps/reporting/overlays/prod', '2b7e0f4', 'degraded', 'synced'),
  ]
}

function gitopsDetail(c: DemoK8sCluster, name: string): GitOpsDetail | null {
  const r = gitopsRows(c).find(x => x.name === name)
  if (!r) return null
  return {
    row: r,
    conditions: r.health === 'degraded' ? [{ type: 'Degraded', status: 'True', reason: 'Restarting', message: 'reporting-batch restarted 7 times in the last hour', at: isoAgo(20 * MIN) }] : [],
    resources: c.apps.filter(a => a.namespace === name).flatMap(a => [
      { kind: a.kind.charAt(0).toUpperCase() + a.kind.slice(1), namespace: a.namespace, name: a.name, sync: 'Synced', health: a.trouble ? 'Degraded' : 'Healthy' },
      ...(a.service ? [{ kind: 'Service', namespace: a.namespace, name: a.name, sync: 'Synced', health: 'Healthy' }] : []),
    ]),
    history: [{ revision: r.revision!, at: r.updatedAt, by: 'gitlab-ci', status: 'Succeeded' }, { revision: '5a9c33e', at: isoAgo(4 * DAY), by: 'gitlab-ci', status: 'Succeeded' }],
  }
}

// ── Vulnerabilities, costs, traffic, history, metrics ──────────────────────

function vulnRows(c: DemoK8sCluster): VulnRow[] {
  if (!c.integrations.trivy) return []
  return c.apps.filter(a => a.namespace !== 'kube-system').map(a => {
    const h = k8sHash(a.image)
    return {
      namespace: a.namespace, name: `${a.kind}-${a.name}-${a.name.split('-')[0]}`, workloadKind: a.kind.charAt(0).toUpperCase() + a.kind.slice(1), workloadName: a.name,
      container: a.name.split('-').slice(-1)[0], image: a.image, scannedAt: isoAgo((1 + h % 20) * HOUR),
      critical: a.image.includes('reporting') ? 2 : h % 9 === 0 ? 1 : 0, high: h % 7, medium: 3 + (h % 11), low: 5 + (h % 17), unknown: h % 2,
    }
  })
}

function vulnDetail(c: DemoK8sCluster, ns: string, name: string): VulnDetail | null {
  const r = vulnRows(c).find(x => x.namespace === ns && x.name === name)
  if (!r) return null
  const v = [
    { id: 'CVE-2025-31498', severity: 'CRITICAL', package: 'libexpat1', installed: '2.5.0-1', fixed: '2.5.0-1+deb12u2', title: 'expat: heap overflow in XML_ResumeParser', score: 9.8 },
    { id: 'CVE-2025-27363', severity: 'HIGH', package: 'libfreetype6', installed: '2.12.1+dfsg-5', fixed: '2.12.1+dfsg-5+deb12u4', title: 'freetype: out-of-bounds write', score: 8.1 },
    { id: 'CVE-2025-22871', severity: 'MEDIUM', package: 'stdlib', installed: 'v1.23.4', fixed: 'v1.23.8', title: 'net/http: request smuggling', score: 5.4 },
    { id: 'CVE-2024-56433', severity: 'LOW', package: 'login', installed: '1:4.13+dfsg1-1', title: 'shadow-utils: default subordinate ID configuration', score: 3.6 },
  ] as VulnDetail['vulnerabilities']
  return { ...r, digest: 'sha256:' + uidOf(r.image ?? '').replace(/-/g, ''), os: 'debian 12.11', scanner: 'Trivy 0.66.0', vulnerabilities: v.filter(x => (r as any)[x.severity.toLowerCase()] > 0 || x.severity === 'LOW') }
}

function costs(c: DemoK8sCluster, url: URL): CostReport {
  const window = (url.searchParams.get('window') ?? '7d') as CostReport['window']
  const aggregate = (url.searchParams.get('aggregate') ?? 'namespace') as CostReport['aggregate']
  const days = window === '24h' ? 1 : window === '30d' ? 30 : 7
  const keys = aggregate === 'node' ? c.nodes.map(n => ({ name: n.name })) : aggregate === 'controller' ? c.apps.map(a => ({ name: a.name, kind: a.kind, namespace: a.namespace })) : demoNamespaces(c).filter(n => !n.startsWith('kube-') || n === 'kube-system').map(n => ({ name: n }))
  const rows: CostRow[] = keys.map(k => {
    const h = k8sHash(k.name)
    const cpu = (0.4 + (h % 60) / 10) * days, ram = (0.3 + (h % 40) / 10) * days, pv = (h % 3) * 0.2 * days
    return { ...k, cpuCost: cpu, ramCost: ram, pvCost: pv, networkCost: 0, gpuCost: 0, totalCost: cpu + ram + pv, cpuEfficiency: 0.2 + (h % 60) / 100, ramEfficiency: 0.3 + (h % 50) / 100, totalEfficiency: 0.25 + (h % 55) / 100, cpuCoresAvg: 0.1 + (h % 30) / 10, ramBytesAvg: (256 + (h % 4000)) * 2 ** 20 }
  })
  rows.push({ name: '__idle__', special: 'idle', cpuCost: 18 * days, ramCost: 9 * days, pvCost: 0, networkCost: 0, gpuCost: 0, totalCost: 27 * days, cpuCoresAvg: 0, ramBytesAvg: 0 })
  return { window, aggregate, rows, total: rows.reduce((t, r) => t + r.totalCost, 0), pricing: { source: 'proxcenter', currency: 'EUR', cpu: 0.021, ram: 0.0029, storage: 0.00011, description: 'Prices set in ProxCenter' } }
}

/** The ingress policy the product would suggest for a demo workload, from the demo traffic. */
function trafficPolicy(c: DemoK8sCluster, q: URLSearchParams): unknown {
  const selectors = new Map(c.apps.map(a => [`${a.namespace}/${a.name}`, { 'app.kubernetes.io/name': a.name }]))
  const r = suggestPolicy(traffic(c), q.get('namespace') ?? '', q.get('workload') ?? '', selectors, new Set(q.getAll('exclude')))
  if (r.ok) return r.value
  // The status the real route answers (traffic/policy/route.ts).
  const status = r.error === 'not_found' ? 404 : 422
  return new Response(JSON.stringify({ error: r.error }), { status, headers: { 'Content-Type': 'application/json' } })
}

function traffic(c: DemoK8sCluster): TrafficReport {
  const shop = c.apps.filter(a => a.namespace === 'shop' || a.namespace === 'payments')
  const nodes: TrafficNode[] = [
    { id: 'world', kind: 'world', name: 'world', system: false },
    ...shop.map(a => ({ id: `${a.namespace}/${a.name}`, kind: 'workload' as const, name: a.name, namespace: a.namespace, workloadKind: a.kind, system: false })),
  ]
  const pairs: [string, string, number][] = [
    ['world', 'shop/storefront', 18420], ['shop/storefront', 'shop/catalog-api', 9611], ['shop/storefront', 'shop/cart', 6210], ['shop/cart', 'shop/redis', 5530],
    ['shop/storefront', 'shop/checkout', 1204], ['shop/checkout', 'payments/payments-api', 1188], ['payments/payments-api', 'payments/ledger-worker', 1170], ['shop/catalog-api', 'shop/postgres', 7340],
  ]
  const edges: TrafficEdge[] = pairs.map(([s, t, n]) => ({
    id: `${s}->${t}`, source: s, target: t, kind: s === 'world' ? 'unprotected' : 'allowed', flows: n, dropped: 0,
    ports: [{ protocol: t.endsWith('redis') ? 'TCP' : t.endsWith('postgres') ? 'TCP' : 'HTTP', port: t.endsWith('redis') ? 6379 : t.endsWith('postgres') ? 5432 : 8080, flows: n, dropped: 0 }],
    dropReasons: [], deniedBy: [], remotes: [], services: [t.split('/')[1]],
    ...(t.endsWith('redis') || t.endsWith('postgres') ? {} : { http: { requests: n, errors: Math.round(n * 0.002) }, mesh: { protocol: 'http', requests: n, errors: Math.round(n * 0.002), mtls: s === 'world' ? 0 : n, connections: Math.round(n / 40) } }),
    lastSeen: Math.floor(Date.now() / 1000) - 5,
  }))
  return { sources: ['istio'], window: '15m' as TrafficReport['window'], flows: edges.reduce((t, e) => t + e.flows, 0), replies: 0, unattributed: 0, lost: 0, nodes, edges, truncated: false, coverage: true }
}

function history(c: DemoK8sCluster): any {
  const entries: TimelineEntry[] = [
    ...demoEvents(c).map(e => {
      const [kind, ref] = e.object.split(' ')
      const [namespace, name] = ref.includes('/') ? ref.split('/') : [undefined, ref]
      return { source: 'event' as const, at: e.lastSeen, firstAt: e.firstSeen, kind, ...(namespace ? { namespace } : {}), name, type: e.type, reason: e.reason, message: e.message, count: e.count }
    }),
    ...c.apps.filter(a => a.namespace === 'shop' || a.namespace === 'team-web').slice(0, 3).map((a, i) => ({
      source: 'rollout' as const, at: isoAgo((i + 1) * 26 * HOUR), kind: 'Deployment', namespace: a.namespace, name: a.name, revision: 4 + i,
      images: [a.image], previousImages: [a.image.replace(/:(\d+)\.(\d+)\.(\d+)/, (_m, x, y) => `:${x}.${Math.max(0, Number(y) - 1)}.0`)], change: 'image' as const,
    })),
    { source: 'action' as const, at: isoAgo(3 * DAY), kind: 'Deployment', namespace: c.apps[0].namespace, name: c.apps[0].name, action: 'restart', status: 'success', user: 'alice@acme.com' },
  ]
  return { entries: entries.sort((a, b) => b.at.localeCompare(a.at)), partial: false, liveUnavailable: false, storedUnavailable: false, truncated: false, retentionDays: 30, since: isoAgo(DAY), until: new Date().toISOString() }
}

function series(seed: string, base: number, amp: number, period: string): [number, number][] {
  const span = period === '7d' ? 7 * DAY : period === '24h' ? DAY : period === '6h' ? 6 * HOUR : HOUR
  const step = span / 120
  const now = Math.floor(Date.now() / step) * step
  const h = k8sHash(seed)
  return Array.from({ length: 121 }, (_, i) => {
    const t = now - span + i * step
    const v = base * (1 + amp * Math.sin(t / (span / (2 + h % 4)) + (h % 7)) + 0.04 * Math.sin(t / 97_000 + h))
    return [Math.floor(t / 1000), Math.max(0, v)] as [number, number]
  })
}

function metricsSeries(c: DemoK8sCluster, url: URL): any {
  const q = url.searchParams
  const kind = q.get('kind') ?? 'pod', ns = q.get('namespace') ?? '', name = q.get('name') ?? '', period = q.get('period') ?? '1h'
  if (kind === 'pod') {
    const p = demoPods(c).find(x => x.namespace === ns && x.name === name)
    const cn = p?.containers ?? [name]
    return {
      cpu: cn.map((n, i) => ({ name: n, points: series(`${name}/${n}/cpu`, i === 0 ? 0.12 : 0.01, 0.35, period) })),
      memory: cn.map((n, i) => ({ name: n, points: series(`${name}/${n}/mem`, (i === 0 ? 320 : 48) * 2 ** 20, 0.08, period) })),
      restarts: (p?.restarts ?? 0) >= 5 ? [{ at: Math.floor((Date.now() - 18 * MIN) / 1000), pod: name, container: cn[0] }] : [], ooms: [],
      requests: Object.fromEntries(cn.map(n => [n, { cpu: 0.25, memory: 512 * 2 ** 20 }])), limits: Object.fromEntries(cn.map(n => [n, { memory: 512 * 2 ** 20 }])),
    }
  }
  const pods = demoPods(c).filter(p => p.app && p.app.name === name && p.namespace === ns)
  const byPod = (k: string, base: number, amp: number) => pods.map(p => ({ name: p.name, points: series(`${p.name}/${k}`, base, amp, period) }))
  const sum = (xs: { points: [number, number][] }[]) => xs.length ? [{ name, points: xs[0].points.map(([t], i) => [t, xs.reduce((s, x) => s + x.points[i][1], 0)] as [number, number]) }] : []
  const cpuByPod = byPod('cpu', 0.14, 0.4), memByPod = byPod('mem', 300 * 2 ** 20, 0.06)
  return { cpuSum: sum(cpuByPod), memSum: sum(memByPod), cpuByPod, memByPod, restarts: [], ooms: [], requestedTotal: { cpu: 0.25 * pods.length, memory: 512 * 2 ** 20 * pods.length }, olderRevisions: false }
}

// ── Compliance audit (security / compliance page, Kubernetes tab) ─────────

/** What the audit reads of a cluster: in-house apps hardened in production, the edge left as shipped. */
function auditInventory(c: DemoK8sCluster): ClusterInventory {
  const prodLike = c.id === 'demo-k8s-prod' || c.id === 'demo-k8s-dev'
  const inHouse = (a: DemoK8sApp) => a.image.startsWith('harbor.acme.internal/')
  const workloads: AuditWorkload[] = c.apps.filter(a => a.namespace !== 'kube-system').map(a => {
    const hardened = prodLike && inHouse(a)
    const container = {
      name: a.name, image: a.image,
      securityContext: hardened ? { runAsNonRoot: true, allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' } } : a.chart ? { runAsNonRoot: true, allowPrivilegeEscalation: false } : {},
      resources: a.cpuReq ? { requests: { cpu: a.cpuReq, memory: a.memReq ?? '256Mi' }, limits: a.name === 'reporting-batch' ? {} : { cpu: a.cpuReq, memory: a.memReq ?? '256Mi' } } : a.chart ? { limits: { memory: '512Mi' } } : {},
      ...(a.service || a.kind !== 'daemonset' ? { readinessProbe: { httpGet: { path: '/healthz', port: 8080 } } } : {}),
    }
    const kind = (a.kind === 'deployment' ? 'Deployment' : a.kind === 'statefulset' ? 'StatefulSet' : 'DaemonSet') as AuditWorkload['kind']
    return { kind, namespace: a.namespace, name: a.name, spec: { automountServiceAccountToken: hardened ? false : undefined, securityContext: hardened ? { runAsNonRoot: true } : {}, containers: [container], ...(a.kind === 'daemonset' && a.namespace === 'csi-proxmox' ? { volumes: [{ name: 'kubelet', hostPath: { path: '/var/lib/kubelet' } }] } : {}) } }
  })
  const namespaces = demoNamespaces(c).map((name): AuditNamespace => ({
    name,
    labels: prodLike && (name === 'shop' || name === 'payments' || name === 'team-api' || name === 'team-web') ? { 'pod-security.kubernetes.io/enforce': 'restricted' } : prodLike && !name.startsWith('kube-') && name !== 'default' ? { 'pod-security.kubernetes.io/enforce': 'baseline' } : {},
  }))
  return {
    workloads, namespaces,
    networkPolicyNamespaces: c.id === 'demo-k8s-prod' ? ['shop', 'payments', 'monitoring', 'argocd'] : c.id === 'demo-k8s-dev' ? ['team-api'] : [],
    serviceAccounts: namespaces.map(n => ({ namespace: n.name, name: 'default', automount: !prodLike })),
    roles: c.id === 'demo-k8s-prod' ? [{ kind: 'ClusterRole', name: 'argocd-application-controller', rules: [{ apiGroups: ['*'], resources: ['*'], verbs: ['*'] }] }] : [],
    bindings: c.id === 'demo-k8s-edge' ? [{ kind: 'ClusterRoleBinding', name: 'edge-ops-admin', roleRef: { kind: 'ClusterRole', name: 'cluster-admin' }, subjects: [{ kind: 'ServiceAccount', name: 'edge-ops', namespace: 'edge-apps' }] }] : [],
    truncated: [], nodeRestriction: { state: 'enabled', source: 'flags' },
  }
}

function auditView(c: DemoK8sCluster) {
  const checks = runK8sAudit(auditInventory(c))
  const walks = K8S_FRAMEWORKS.map(def => ({ def, walk: getK8sCrosswalk(def.id) }))
  const refs = Object.fromEntries(K8S_CHECK_IDS.map(id => [id, {
    ...CHECK_REFERENCES[id],
    controls: walks.map(({ def, walk }) => ({ frameworkId: def.id, framework: def.name, ids: walk[id]?.controlIds ?? [] })).filter(x => x.ids.length),
  }]))
  const frameworks = walks.map(({ def, walk }) => {
    const a = assessFramework(checks, def, walk)
    return { id: def.id, name: def.name, satisfied: a.satisfied, partial: a.partial, failed: a.failed, assessed: a.assessedControls }
  })
  return { cluster: { id: c.id, name: c.name }, checks, refs, summary: computeScore(checks), frameworks, truncated: [], collectedAt: isoAgo(3 * MIN) }
}

export function resolveK8sComplianceMock(method: string, cleanPath: string): any | null {
  if (method !== 'GET' || !cleanPath.startsWith('/api/v1/compliance/kubernetes')) return null
  if (cleanPath === '/api/v1/compliance/kubernetes') return { clusters: DEMO_K8S_CLUSTERS.map(c => ({ id: c.id, name: c.name, version: c.version, distro: c.distro })) }
  const m = /^\/api\/v1\/compliance\/kubernetes\/([^/]+)(\/frameworks|\/acceptances)?$/.exec(cleanPath)
  const c = m ? demoK8sCluster(decodeURIComponent(m[1])) : undefined
  if (!c) return null
  if (m![2] === '/acceptances') return { data: [] }
  if (m![2] === '/frameworks') {
    const checks = runK8sAudit(auditInventory(c))
    return { data: K8S_FRAMEWORKS.map(def => assessFramework(checks, def, getK8sCrosswalk(def.id))), nodes: [] }
  }
  return auditView(c)
}

// ── Helm ────────────────────────────────────────────────────────────────────

function helmReleases(c: DemoK8sCluster): HelmReleaseRow[] {
  const seen = new Set<string>()
  const out: HelmReleaseRow[] = []
  for (const a of c.apps.filter(x => x.chart)) {
    const name = a.chart![0] === 'kube-prometheus-stack' ? 'kube-prometheus-stack' : a.namespace === 'shop' || a.namespace === 'team-api' ? a.name : a.chart![0]
    const key = `${a.namespace}/${name}`
    if (seen.has(key)) continue
    seen.add(key)
    const revisions = 1 + (k8sHash(key) % 6)
    out.push({ namespace: a.namespace, name, revision: revisions, status: 'deployed', revisions, chart: a.chart![0], chartVersion: a.chart![1], appVersion: a.chart![2], updatedAt: isoAgo((1 + (k8sHash(key) % 40)) * DAY) })
  }
  return out.sort((a, b) => a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name))
}

function helmRevisions(c: DemoK8sCluster, ns: string, name: string) {
  const r = helmReleases(c).find(x => x.namespace === ns && x.name === name)
  if (!r) return { revisions: [] }
  return {
    revisions: Array.from({ length: r.revisions }, (_, i) => r.revisions - i).map(rev => ({
      revision: rev, status: rev === r.revisions ? 'deployed' : 'superseded', chart: r.chart, chartVersion: r.chartVersion, appVersion: r.appVersion,
      description: rev === 1 ? 'Install complete' : 'Upgrade complete', updatedAt: isoAgo((r.revisions - rev) * 9 * DAY + DAY),
    })),
  }
}

// ── Registries ──────────────────────────────────────────────────────────────

const REGISTRIES: RegistryPublic[] = [
  { id: 'demo-reg-harbor', name: 'Harbor (on-prem)', kind: 'harbor', apiUrl: 'https://harbor.acme.internal', registryHost: 'harbor.acme.internal', namespace: null, username: 'robot$proxcenter', hasSecret: true, hasCa: true, insecureSkipTlsVerify: false, lastCheckAt: isoAgo(20 * MIN), lastCheckOk: true, lastCheckError: null, createdAt: isoAgo(120 * DAY) },
  { id: 'demo-reg-ghcr', name: 'GitHub Container Registry', kind: 'ghcr', apiUrl: 'https://ghcr.io', registryHost: 'ghcr.io', namespace: 'acme', username: 'acme-ci', hasSecret: true, hasCa: false, insecureSkipTlsVerify: false, lastCheckAt: isoAgo(20 * MIN), lastCheckOk: true, lastCheckError: null, createdAt: isoAgo(80 * DAY) },
]

function repositories(id: string) {
  const repos = id === 'demo-reg-harbor'
    ? ['shop/storefront', 'shop/cart', 'shop/checkout', 'shop/catalog-api', 'shop/orders-api', 'payments/api', 'payments/ledger-worker', 'data/reporting-batch', 'data/exporter', 'iot/sensor-gateway', 'iot/video-analytics', 'iot/firmware-sync']
    : ['acme/proxcenter-agent', 'acme/docs-site']
  return { items: repos.map(r => ({ name: r, ref: r, tagCount: 4 + (k8sHash(r) % 30), updatedAt: isoAgo((1 + (k8sHash(r) % 20)) * DAY) })), truncated: false }
}

function tags(ref: string) {
  const imgs = DEMO_K8S_CLUSTERS.flatMap(c => c.apps.map(a => a.image)).filter(i => i.includes(`/${ref}:`)).map(i => i.split(':').pop()!)
  const base = [...new Set([...imgs, 'latest'])]
  return { items: base.map((t, i) => ({ name: t, digest: `sha256:${uidOf(`${ref}:${t}`).replace(/-/g, '')}${uidOf(t).replace(/-/g, '').slice(0, 32)}`, size: 48_000_000 + (k8sHash(t) % 200_000_000), updatedAt: isoAgo((i + 1) * 3 * DAY) })), truncated: false }
}

function registryUsage(id: string) {
  const host = REGISTRIES.find(r => r.id === id)?.registryHost ?? ''
  const uses: Record<string, any[]> = {}
  for (const c of DEMO_K8S_CLUSTERS) {
    for (const a of c.apps.filter(x => x.image.startsWith(`${host}/`))) {
      const repo = a.image.slice(host.length + 1).split(':')[0]
      ;(uses[repo] ??= []).push({ clusterId: c.id, clusterName: c.name, namespace: a.namespace, kind: a.kind, name: a.name, image: a.image, tag: a.image.split(':').pop() })
    }
  }
  return { uses, clusters: DEMO_K8S_CLUSTERS.map(c => ({ clusterId: c.id, clusterName: c.name, ok: true })), readAt: isoAgo(5 * MIN) }
}

// ── Static answers ──────────────────────────────────────────────────────────

const TARGETS: BackupTargetListItem[] = [{ ...S3_TARGET, clusters: ['prod-rke2'] }]

export const K8S_MOCKS: DemoMockMap = {
  get 'GET:/api/v1/k8s/clusters'() { return { clusters: DEMO_K8S_CLUSTERS.map(clusterRow) } },
  // The K8S add-on: 50 nodes licensed (the demo license), the fleet's nodes in use.
  get 'GET:/api/v1/k8s/node-quota'() { return { licensed: 50, used: DEMO_K8S_CLUSTERS.reduce((n, c) => n + c.nodes.length, 0) } },
  get 'GET:/api/v1/k8s/clusters/counts'() {
    return { counts: Object.fromEntries(DEMO_K8S_CLUSTERS.map(c => [c.id, { nodes: c.nodes.length, pods: demoPods(c).length }])) }
  },
  get 'GET:/api/v1/k8s/fleet/problems'() { return { problems: demoFleetProblems() } },
  get 'GET:/api/v1/k8s/fleet/summary'() { return { clusters: demoFleetSummary() } },
  get 'GET:/api/v1/k8s/registries'() { return { registries: REGISTRIES } },
  'GET:/api/v1/k8s/backup-targets': { targets: TARGETS },
  get 'GET:/api/v1/k8s/projects'() { return { projects: [{ id: 'demo-proj-shop', name: 'Shop', clusterName: 'prod-rke2' }, { id: 'demo-proj-payments', name: 'Payments', clusterName: 'prod-rke2' }] } },
  // Settings > Kubernetes: the orchestrator's defaults and bounds (provisioning tuning, fleet sweep).
  'GET:/api/v1/k8s/settings': {
    settings: { parallelism: 2, applyTimeoutMinutes: 60, destroyTimeoutMinutes: 30 },
    defaults: { parallelism: 2, applyTimeoutMinutes: 60, destroyTimeoutMinutes: 30 },
    min: { parallelism: 1, applyTimeoutMinutes: 15, destroyTimeoutMinutes: 10 },
    max: { parallelism: 5, applyTimeoutMinutes: 240, destroyTimeoutMinutes: 120 },
  },
  'GET:/api/v1/k8s/settings/monitoring': { enabled: true, intervalMinutes: 2, alertsEnabled: true, minSeverity: 'warning', waitMinutes: 10, certWarnDays: 30, certCritDays: 7 },
  'GET:/api/v1/k8s/settings/pod-access': { enabled: true },
  'GET:/api/v1/k8s/settings/events': { retentionDays: 30 },
  'GET:/api/v1/k8s/settings/audit': { nodeRestrictionProbe: true },
}

// ── Resolver ────────────────────────────────────────────────────────────────

const CLUSTER_RE = /^\/api\/v1\/k8s\/clusters\/([^/]+)(\/.*)?$/

function fleetSearch(url: URL) {
  const q = (url.searchParams.get('q') ?? '').toLowerCase()
  const kind = url.searchParams.get('kind') || ''
  const kinds = kind ? [kind] : ['deployment', 'statefulset', 'daemonset', 'service', 'ingress', 'pod', 'node', 'namespace']
  const objects = DEMO_K8S_CLUSTERS.flatMap(c => kinds.flatMap(k => demoList(c, k).filter(i => i.name.toLowerCase().includes(q)).map(i => ({
    clusterId: c.id, clusterName: c.name, kind: k, ...(i.namespace ? { namespace: i.namespace } : {}), name: i.name, uid: i.uid,
  }))))
  const limit = Number(url.searchParams.get('limit') ?? 50)
  return { objects: objects.slice(0, limit), more: objects.length > limit, incomplete: [] }
}

function namespaceState(c: DemoK8sCluster, name: string) {
  const apps = c.apps.filter(a => a.namespace === name)
  const pods = demoPods(c).filter(p => p.namespace === name)
  return {
    name, phase: 'Active', labels: { 'kubernetes.io/metadata.name': name }, annotations: {}, reserved: { 'kubernetes.io/metadata.name': name },
    podSecurity: name === 'kube-system' ? 'privileged' : null, quota: null, otherQuotas: [],
    contents: {
      pods: pods.length, podsRunning: pods.filter(p => p.phase === 'Running').length,
      deployments: apps.filter(a => a.kind === 'deployment').length, statefulsets: apps.filter(a => a.kind === 'statefulset').length,
      daemonsets: apps.filter(a => a.kind === 'daemonset').length, services: apps.filter(a => a.service).length, volumes: apps.filter(a => a.pvcGi).length, truncated: false,
    },
    helmReleases: helmReleases(c).filter(r => r.namespace === name).map(r => r.name),
    gitops: c.id === 'demo-k8s-prod' && (name === 'shop' || name === 'payments') ? 'argocd' : null,
    protected: name.startsWith('kube-') || name === 'default',
    brick: name === 'csi-proxmox' ? 'csi' : name === 'metallb-system' ? 'metallb' : null,
    project: c.id === 'demo-k8s-prod' && name === 'shop' ? { id: 'demo-proj-shop', name: 'Shop' } : c.id === 'demo-k8s-prod' && name === 'payments' ? { id: 'demo-proj-payments', name: 'Payments' } : null,
  }
}

/** The projects of a cluster: the production one has two, isolated from the rest. */
function projectsOf(c: DemoK8sCluster) {
  if (c.id !== 'demo-k8s-prod') return []
  return [
    { id: 'demo-proj-shop', name: 'Shop', description: 'The web shop and its data', networkIsolation: true, quota: { cpu: '24', memory: '48Gi', pods: '120' }, namespaces: ['shop'], members: 6, createdAt: isoAgo(100 * DAY) },
    { id: 'demo-proj-payments', name: 'Payments', description: 'Payment API and ledger', networkIsolation: true, quota: { cpu: '12', memory: '24Gi', pods: '60' }, namespaces: ['payments'], members: 3, createdAt: isoAgo(90 * DAY) },
  ]
}

function clusterRoute(c: DemoK8sCluster, method: string, sub: string, url: URL): any | null {
  const q = url.searchParams
  if (method === 'GET') {
    switch (sub) {
      case '': return q.get('refresh') ? clusterDetail(c) : { cluster: clusterRow(c) }
      case '/metrics': {
        if (q.get('scope') === 'pod') {
          return { pods: demoPods(c).filter(p => p.phase === 'Running').map(p => ({ namespace: p.namespace, name: p.name, cpuPct: 1 + (k8sHash(`${p.name}/c`) % 18), memPct: 1 + (k8sHash(`${p.name}/m`) % 14) })) }
        }
        const nodes = demoNodeMetrics(c)
        return { nodes, totalNodes: nodes.length, reportingNodes: nodes.length, sampleTime: new Date().toISOString() }
      }
      case '/resources': {
        const kind = q.get('kind') ?? ''
        const ns = q.get('namespace') || undefined
        const name = q.get('name')
        if (name) {
          const detail = resourceDetail(c, kind, name, ns)
          return detail ? { detail } : { detail: null, errorCode: 'not_found' }
        }
        return { items: demoList(c, kind, ns), truncated: false }
      }
      case '/events': {
        const name = q.get('name')
        const items = demoEvents(c).filter(e => !name || e.object.endsWith(`/${name}`) || e.object.endsWith(` ${name}`))
        return { items }
      }
      case '/node-vms': return { nodes: demoNodeVms(c) }
      case '/certificates': return certificates(c)
      case '/metrics/top': return topPods(c)
      case '/infra': return infra(c)
      case '/infra/volumes': return { volumes: c.apps.filter(a => a.pvcGi).map(a => ({ pv: `pvc-${uidOf(`${c.id}/${a.name}/pv`)}`, namespace: a.namespace, claim: `data-${a.name}-0`, size: `${a.pvcGi}Gi`, storage: 'ceph-vm', volume: `vm-9999-pvc-${uidOf(a.name).slice(0, 8)}` })) }
      case '/integrations': return c.integrations
      case '/projects': return {
        projects: projectsOf(c),
        access: { all: true, view: null, manage: null, exec: null, namespaceProjects: null, asSelf: null },
        memberExposure: { nodePort: false, loadBalancer: true },
      }
      case '/policies/network': return demoNetwork(c, projectsOf(c))
      case '/deploy-options': return deployOptions(c, q.get('namespace'))
      // An imported cluster has no layout: the add-workers and upgrade buttons stay hidden, as for the real route's refusal.
      case '/workers': return workers(c) ?? { status: 'none', phase: '', progress: 0, error: null, layout: null, upgrade: null }
      case '/kubeconfig': return { kubeconfig: `apiVersion: v1\nkind: Config\nclusters:\n- name: ${c.name}\n  cluster:\n    server: ${c.apiServerUrl}\n# demo: credentials are not issued\n`, name: c.name }
      case '/logs': return { container: q.get('container') ?? '', logs: podLogs(c, q.get('namespace') ?? '', q.get('pod') ?? ''), truncated: false }
      case '/manifest': {
        const d = resourceDetail(c, q.get('kind') ?? '', q.get('name') ?? '', q.get('namespace') || undefined)
        return { yaml: d?.yaml ?? '' }
      }
      case '/node-backups': return nodeBackups(c)
      case '/etcd': return etcd(c)
      case '/velero': return velero(c)
      case '/helm/releases': return { releases: helmReleases(c), truncated: false }
      case '/upgrade': return c.source === 'deployed' ? { current: c.version, candidates: c.distro === 'rke2' ? ['v1.36.7+rke2r1', 'v1.37.2+rke2r1'] : ['v1.36.6+k3s1'], path: [] } : null
      case '/user-access': return { enabled: false, ttlHours: 8, twoFactor: true, passwordRequired: true, grants: { cluster: null, namespaces: {} }, limit: null, access: null, canManage: true, accesses: [] }
      case '/user-access/limits': return { limits: [], candidates: [] }
      case '/relay': return demoRelay(c.id)
      case '/relay/sessions': return demoRelaySessions(c.id, q)
      case '/custom-resources': return { crds: [] }
      case '/applications': return { applications: buildApplications(rawWorkloads(c)), truncated: [] }
      case '/gitops': return { argocd: c.id === 'demo-k8s-prod', flux: false, rows: gitopsRows(c), truncated: false, failed: [] }
      case '/vulnerabilities': return { rows: vulnRows(c), truncated: false }
      case '/costs': return costs(c, url)
      case '/costs/rates': return { rates: { cpu: 0.021, ram: 0.0029, storage: 0.00011, currency: 'EUR' }, capacity: null }
      case '/traffic': return traffic(c)
      case '/traffic/policy': return trafficPolicy(c, q)
      case '/history': return history(c)
      case '/metrics/series': return metricsSeries(c, url)
      case '/metrics/source': return { source: { mode: 'auto', url: null, hasToken: false, detected: 'kube-prometheus-stack', status: 'ok' }, candidates: [] }
      case '/revisions': return { revisions: [] }
      case '/access': return demoAccess(q.get('subject'))
      case '/topology': return topology(c, q.get('namespace') ?? 'all')
    }
    const ns = /^\/namespaces\/([^/]+)$/.exec(sub)
    if (ns) return namespaceState(c, decodeURIComponent(ns[1]))
    const rel = /^\/helm\/releases\/([^/]+)\/([^/]+)$/.exec(sub)
    if (rel) return helmRevisions(c, decodeURIComponent(rel[1]), decodeURIComponent(rel[2]))
    const relRev = /^\/helm\/releases\/([^/]+)\/([^/]+)\/revisions\/(\d+)$/.exec(sub)
    if (relRev) return { notes: `${decodeURIComponent(relRev[2])} is deployed.\nThis release is shown by the ProxCenter demo.`, values: '# values of the demo release\n', computedValues: '# values of the demo release\n', manifest: null, hooks: [] }
    const go = /^\/gitops\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(sub)
    if (go) return gitopsDetail(c, decodeURIComponent(go[3]))
    const vd = /^\/vulnerabilities\/([^/]+)\/([^/]+)$/.exec(sub)
    if (vd) return vulnDetail(c, decodeURIComponent(vd[1]), decodeURIComponent(vd[2]))
    const relPx = /^\/helm\/releases\/([^/]+)\/([^/]+)\/proxmox$/.exec(sub)
    if (relPx) return { volumes: [], addresses: [] }
    return null
  }
  if (method === 'POST' && sub === '/shells') {
    const shells: Record<string, 'sh' | 'bash' | 'none'> = {}
    for (const p of demoPods(c)) {
      p.containers.forEach((cn, i) => { shells[`${p.namespace}/${p.name}/${cn}`] = p.namespace === 'csi-proxmox' || i > 0 && cn.startsWith('csi-') ? 'none' : 'sh' })
    }
    return { shells }
  }
  return null
}

export function resolveK8sMock(method: string, cleanPath: string, url: URL): any | null {
  const audit = resolveK8sComplianceMock(method, cleanPath)
  if (audit) return audit
  if (!cleanPath.startsWith('/api/v1/k8s/')) return null
  if (method === 'GET' && cleanPath === '/api/v1/k8s/fleet/search') return fleetSearch(url)
  const reg = /^\/api\/v1\/k8s\/registries\/([^/]+)\/(repositories|tags|usage|pull-secrets)$/.exec(cleanPath)
  if (method === 'GET' && reg) {
    if (reg[2] === 'repositories') return repositories(reg[1])
    if (reg[2] === 'tags') return tags(url.searchParams.get('ref') ?? '')
    if (reg[2] === 'usage') return registryUsage(reg[1])
    return { items: [], clusters: DEMO_K8S_CLUSTERS.map(c => ({ clusterId: c.id, clusterName: c.name, ok: true })) }
  }
  const m = CLUSTER_RE.exec(cleanPath)
  if (!m || m[1] === 'counts' || m[1] === 'provision' || m[1] === 'validate') return null
  const c = demoK8sCluster(decodeURIComponent(m[1]))
  if (!c) return null
  return clusterRoute(c, method, m[2] ?? '', url)
}

export { DEMO_PROD_CONNECTION }
