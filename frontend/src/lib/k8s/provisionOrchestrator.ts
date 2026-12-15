// src/lib/k8s/provisionOrchestrator.ts
// Thin wrapper around orchestratorFetch for the Go orchestrator's Talos
// provisioning endpoints. Tenant scoping flows automatically through
// orchestratorFetch's X-Tenant-ID header (see src/lib/orchestrator/client.ts),
// so these wrappers never take a tenantId param.

import { orchestratorFetch } from '@/lib/orchestrator/client'
import { orchestratorPath } from '@/lib/orchestrator/path'

export interface ProvisionNodeSpec {
  name: string
  ip: string
  vmid: number
  /** A worker sized on its own (cores, memory in MiB, disk in GiB); absent = the cluster's worker sizing. */
  cores?: number
  memory?: number
  disk?: number
  /** The Proxmox host of the node's VM; absent = the request's pveNode. */
  pveNode?: string
}

export interface ProvisionRequest {
  // 'talos' | 'k3s' on the wire. Flat optional per-distro fields, NOT a
  // discriminated union (tsconfig strict:false union-narrowing caveat).
  distro: string
  clusterName: string
  connectionId: string
  /** The main host: the one of every node without its own, and of the first image download. */
  pveNode: string
  imageDatastore: string
  /** The image datastore is shared by the hosts: the image is downloaded once. */
  imageDatastoreShared?: boolean
  vmDatastore: string
  bridge: string
  vlan: number
  subnetPrefix: number
  gateway: string
  dns: string[]
  // talos fields (present when distro === 'talos')
  talosVersion?: string
  kubernetesVersion?: string
  schematicId?: string
  // k3s fields (present when distro === 'k3s'); join tokens are NOT sent,
  // the backend generates them.
  k3sVersion?: string
  osImageUrl?: string
  osImageChecksum?: string
  snippetDatastore?: string
  // rke2 fields (present when distro === 'rke2'); reuses osImageUrl/
  // osImageChecksum/snippetDatastore. Join tokens are NOT sent.
  rke2Version?: string
  // kubeadm fields (present when distro === 'kubeadm'); reuses osImageUrl/
  // osImageChecksum/snippetDatastore. The control-plane VIP is a dedicated
  // free IP in the node subnet (kube-vip HA endpoint). Join/cert secrets are
  // NOT sent: the orchestrator mints them per run.
  kubeadmVersion?: string
  cni?: string
  controlPlaneVip?: string
  // k3s only: leave out ServiceLB and local-path when MetalLB or the Proxmox CSI driver replace them.
  disableServiceLB?: boolean
  disableLocalStorage?: boolean
  /** The infrastructure bricks ticked in the wizard; kept by ProxCenter, never sent to the orchestrator. */
  bricks?: { csi?: { storages: string[]; defaultStorage?: string }; metallb?: { range: string } }
  // Pod and service ranges; empty means the distribution's own default. The
  // orchestrator refuses ranges that overlap each other or the node network.
  podCIDR?: string
  serviceCIDR?: string
  controlPlane: ProvisionNodeSpec[]
  workers: ProvisionNodeSpec[]
  cpCores: number
  cpMemory: number
  cpDisk: number
  workerCores: number
  workerMemory: number
  workerDisk: number
}

export interface RunStatus {
  id: string
  status: string
  phase: string
  progress: number
  // Present on backends that speak the multi-distro contract.
  distro?: string
  // What the run was started with; the cluster is registered under them.
  clusterName?: string
  connectionId?: string
  error?: string
  // The deployed topology (no secret), once the run has completed.
  layout?: WorkerLayout
}

/** The nodes of a deployed cluster and what a new worker gets. */
export interface WorkerLayout {
  controlPlane: ProvisionNodeSpec[]
  workers: ProvisionNodeSpec[]
  gateway: string
  subnetPrefix: number
  controlPlaneVip?: string
  workerCores: number
  workerMemory: number
  workerDisk: number
  /** False for a cluster deployed before its join tokens were kept. */
  changeable: boolean
  /** The release the nodes run, and whether ProxCenter can raise it (k3s, RKE2). */
  version?: string
  upgradable?: boolean
  /** The Talos release of a Talos cluster, which bounds its Kubernetes versions. */
  talosVersion?: string
  /** Where the cluster lives: a new worker goes on a host offering the same datastores and bridge. */
  connectionId?: string
  pveNode?: string
  imageDatastore?: string
  vmDatastore?: string
  snippetDatastore?: string
  bridge?: string
  /** Address ranges a new node must not take (the MetalLB pool), added by the interface's route. */
  reservedRanges?: { first: string; last: string }[]
}

export interface ProvisionRunNode {
  name: string
  role: string
  vmid: number
  ip: string
}

export interface RunOutputs {
  kubeconfig: string
  // Only Talos runs produce a talosconfig; k3s returns kubeconfig + nodes.
  talosconfig?: string
  nodes: ProvisionRunNode[]
}

export interface ProvisionLogLine {
  level: string
  message: string
  createdAt: string
}

export async function startProvision(
  req: ProvisionRequest,
  idempotencyKey: string
): Promise<{ ok: boolean; error?: string; value?: { runId: string; status: string } }> {
  try {
    const value = await orchestratorFetch<{ runId: string; status: string }>('/k8s/provision', {
      method: 'POST',
      // The key travels in the body: orchestratorFetch owns the request headers.
      body: { ...req, idempotencyKey },
    })
    return { ok: true, value }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'provisioning request failed' }
  }
}

export async function getProvisionRun(
  runId: string
): Promise<{ ok: boolean; error?: string; value?: { run: RunStatus; outputs?: RunOutputs } }> {
  try {
    const value = await orchestratorFetch<{ run: RunStatus; outputs?: RunOutputs }>(orchestratorPath`/k8s/provision/${runId}`)
    return { ok: true, value }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'provisioning request failed' }
  }
}

/**
 * getProvisionRun for a completed run whose kubeconfig the orchestrator no
 * longer holds (it restarted before the cluster was registered): it reads the
 * kubeconfig again from the cluster (SSH to a server node, or Talos's
 * OpenTofu outputs).
 */
export async function recoverProvisionRun(
  runId: string
): Promise<{ ok: boolean; error?: string; value?: { run: RunStatus; outputs?: RunOutputs } }> {
  try {
    const value = await orchestratorFetch<{ run: RunStatus; outputs?: RunOutputs }>(orchestratorPath`/k8s/provision/${runId}/recover`, { method: 'POST' })
    return { ok: true, value }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'provisioning request failed' }
  }
}

export async function getProvisionLogs(
  runId: string,
  limit: number
): Promise<{ ok: boolean; error?: string; value?: { logs: ProvisionLogLine[] } }> {
  try {
    const base = orchestratorPath`/k8s/provision/${runId}/logs`
    const path = limit > 0 ? `${base}?limit=${limit}` : base
    const value = await orchestratorFetch<{ logs: ProvisionLogLine[] }>(path)
    return { ok: true, value }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'provisioning request failed' }
  }
}

export async function destroyProvisionRun(
  runId: string
): Promise<{ ok: boolean; error?: string; value?: { status: string } }> {
  try {
    const value = await orchestratorFetch<{ status: string }>(orchestratorPath`/k8s/provision/${runId}/destroy`, {
      method: 'POST',
    })
    return { ok: true, value }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'provisioning request failed' }
  }
}

/**
 * Marks a run whose cluster was removed from ProxCenter with its VMs kept:
 * the orchestrator stops counting it against the K8S node quota. Nothing is
 * destroyed.
 */
export async function detachProvisionRun(runId: string): Promise<{ ok: boolean; error?: string }> {
  try {
    await orchestratorFetch(orchestratorPath`/k8s/provision/${runId}/detach`, { method: 'POST' })
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'provisioning request failed' }
  }
}

/**
 * Raises the Kubernetes version of a completed k3s or RKE2 deployment, node by
 * node, in the background (status "scaling", phase "upgrade").
 */
export async function upgradeCluster(
  runId: string,
  version: string
): Promise<{ ok: boolean; error?: string; value?: { runId: string; status: string } }> {
  try {
    const value = await orchestratorFetch<{ runId: string; status: string }>(orchestratorPath`/k8s/provision/${runId}/upgrade`, {
      method: 'POST',
      body: { version },
    })
    return { ok: true, value }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'provisioning request failed' }
  }
}

/**
 * Replaces the worker list of a completed deployment; the orchestrator
 * creates the added workers and destroys the removed ones in the background
 * (status "scaling", back to "completed" when done).
 */
export async function changeWorkers(
  runId: string,
  workers: ProvisionNodeSpec[]
): Promise<{ ok: boolean; error?: string; value?: { runId: string; status: string } }> {
  try {
    const value = await orchestratorFetch<{ runId: string; status: string }>(orchestratorPath`/k8s/provision/${runId}/workers`, {
      method: 'POST',
      body: { workers },
    })
    return { ok: true, value }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'provisioning request failed' }
  }
}

/**
 * How hard a cluster deployment may push Proxmox and how long it may take:
 * resources OpenTofu creates or destroys at once, and the deadlines of a
 * deployment and of a destruction.
 */
export interface ProvisionTuning {
  parallelism: number
  applyTimeoutMinutes: number
  destroyTimeoutMinutes: number
}

/** The tuning in force, the orchestrator configuration's defaults and the bounds. */
export interface ProvisionSettings {
  settings: ProvisionTuning
  defaults: ProvisionTuning
  min: ProvisionTuning
  max: ProvisionTuning
}

export async function getProvisionSettings(): Promise<{ ok: boolean; error?: string; value?: ProvisionSettings }> {
  try {
    return { ok: true, value: await orchestratorFetch<ProvisionSettings>('/k8s/provision/settings') }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'provisioning request failed' }
  }
}

export async function saveProvisionSettings(tuning: ProvisionTuning): Promise<{ ok: boolean; error?: string; value?: ProvisionSettings }> {
  try {
    return { ok: true, value: await orchestratorFetch<ProvisionSettings>('/k8s/provision/settings', { method: 'PUT', body: tuning }) }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'provisioning request failed' }
  }
}

export interface EtcdSettingsBody { scheduleCron: string; retention: number; s3: boolean }
export interface EtcdRestoreS3 {
  endpoint: string; bucket: string; folder: string; region: string; accessKey: string; secretKey: string; insecure: boolean; skipTlsVerify: boolean
}

/** Takes an etcd snapshot on the first server of a k3s or RKE2 deployment, copied to the S3 target of its settings with s3, in the background (phase "etcd-snapshot"). */
export async function etcdSnapshot(runId: string, name: string, s3: boolean): Promise<{ ok: boolean; error?: string; value?: { runId: string; status: string } }> {
  try {
    const value = await orchestratorFetch<{ runId: string; status: string }>(orchestratorPath`/k8s/provision/${runId}/etcd/snapshot`, { method: 'POST', body: { name, s3 } })
    return { ok: true, value }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'provisioning request failed' }
  }
}

/** Writes the snapshot settings on every server and restarts them one by one, in the background (phase "etcd-settings"). */
export async function applyEtcdSettings(runId: string, settings: EtcdSettingsBody): Promise<{ ok: boolean; error?: string; value?: { runId: string; status: string } }> {
  try {
    const value = await orchestratorFetch<{ runId: string; status: string }>(orchestratorPath`/k8s/provision/${runId}/etcd/settings`, { method: 'PUT', body: settings })
    return { ok: true, value }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'provisioning request failed' }
  }
}

/** Puts the cluster back on a snapshot, in the background (phase "etcd-restore"). The S3 keys are only ever in this request's body. */
export async function restoreEtcd(runId: string, snapshot: string, s3: EtcdRestoreS3 | null): Promise<{ ok: boolean; error?: string; value?: { runId: string; status: string } }> {
  try {
    const value = await orchestratorFetch<{ runId: string; status: string }>(orchestratorPath`/k8s/provision/${runId}/etcd/restore`, { method: 'POST', body: s3 ? { snapshot, s3 } : { snapshot } })
    return { ok: true, value }
  } catch (e: any) {
    // The orchestrator's answer never holds the keys; the error is its code only.
    return { ok: false, error: e?.message ?? 'provisioning request failed' }
  }
}

/** The snapshot settings a rebuilt cluster's new servers are given again. */
export interface EtcdRebuildSettings { scheduleCron: string; retention: number; s3: boolean }

/**
 * Puts the cluster back on new nodes, in the background (phase "etcd-rebuild"): every VM of
 * its run is created again, then the S3 snapshot is restored onto them. The S3 keys are only
 * ever in this request's body.
 */
export async function rebuildEtcd(runId: string, snapshot: string, s3: EtcdRestoreS3, settings: EtcdRebuildSettings | null): Promise<{ ok: boolean; error?: string; value?: { runId: string; status: string } }> {
  try {
    const value = await orchestratorFetch<{ runId: string; status: string }>(orchestratorPath`/k8s/provision/${runId}/etcd/rebuild`, { method: 'POST', body: settings ? { snapshot, s3, settings } : { snapshot, s3 } })
    return { ok: true, value }
  } catch (e: any) {
    // The orchestrator's answer never holds the keys; the error is its code only.
    return { ok: false, error: e?.message ?? 'provisioning request failed' }
  }
}

/** Deletes one local etcd snapshot file on the server that holds it; its S3 copy, if any, stays. */
export async function etcdDeleteSnapshot(runId: string, node: string, name: string): Promise<{ ok: boolean; error?: string }> {
  try {
    await orchestratorFetch<{ deleted: boolean }>(orchestratorPath`/k8s/provision/${runId}/etcd/snapshot/delete`, { method: 'POST', body: { node, name } })
    return { ok: true }
  } catch (e: any) {
    return { ok: false, error: e?.message ?? 'provisioning request failed' }
  }
}
