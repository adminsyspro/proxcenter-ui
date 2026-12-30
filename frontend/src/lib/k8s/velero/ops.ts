// What ProxCenter reads and writes in a cluster for its application backups,
// through the Kubernetes API: Velero's deployment and storage location, the
// Secret holding the S3 keys, and the velero.io/v1 objects (backups,
// schedules, restores, deletion requests). Velero does the work.

import { AppsV1Api, CoreV1Api, CustomObjectsApi } from '@kubernetes/client-node'
import type { K8sErrorCode } from '../server/errors'
import { classifyK8sError } from '../server/errors'
import { buildKubeClient, type BuildKubeClientInput } from '../server/client'
import { VELERO_NAMESPACE, VELERO_SECRET, VELERO_SECRET_KEY } from './values'
import { projectOfNamespace } from '@/lib/k8s/projects/repository'

type OpResult<T> = { ok: boolean; errorCode?: K8sErrorCode; value?: T }

const PER_CALL_TIMEOUT_MS = 10_000
const LIST_CAP = 500
const LIST_MAX = 5000
const GROUP = 'velero.io'
const VERSION = 'v1'
const MANAGED_BY_LABEL = 'app.kubernetes.io/managed-by'
const MANAGED_BY = 'proxcenter'
const PSA_ENFORCE = 'pod-security.kubernetes.io/enforce'
const SCHEDULE_LABEL = 'velero.io/schedule-name'
const LOCATION = 'default'

function withDeadline<T>(p: Promise<T>, ms = PER_CALL_TIMEOUT_MS): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`k8s call exceeded ${ms}ms deadline`)), ms)
    void p.then(v => { clearTimeout(timer); resolve(v) }, e => { clearTimeout(timer); reject(e) })
  })
}

const isNotFound = (err: unknown) => classifyK8sError(err) === 'not_found'
const ttl = (hours: number) => `${hours}h0m0s`
/** Hours of a Velero duration ("720h0m0s"); null for anything else. */
const hoursOf = (v: unknown): number | null => {
  const m = typeof v === 'string' ? /^(\d+)h/.exec(v) : null
  return m ? Number(m[1]) : null
}
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [])
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)

function clients(input: BuildKubeClientInput) {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return null
  return { custom: built.makeApiClient(CustomObjectsApi), core: built.makeApiClient(CoreV1Api), apps: built.makeApiClient(AppsV1Api) }
}

async function guard<T>(input: BuildKubeClientInput, fn: (c: NonNullable<ReturnType<typeof clients>>) => Promise<T>): Promise<OpResult<T>> {
  const c = clients(input)
  if (!c) return { ok: false, errorCode: 'config' }
  try {
    return { ok: true, value: await fn(c) }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}

export type VeleroPresence = 'absent' | 'proxcenter' | 'foreign'

export interface VeleroDetection {
  present: VeleroPresence
  ready: boolean
  version: string | null
  /** The default storage location's state as Velero last checked it. */
  location: { phase: string; message: string | null } | null
}

/**
 * Whether Velero runs in the cluster, and whose: ProxCenter's when the
 * Secret it writes is there, another's (installed by hand, another tool)
 * otherwise, which ProxCenter then leaves alone.
 */
export function detectVelero(input: BuildKubeClientInput): Promise<OpResult<VeleroDetection>> {
  return guard(input, async c => {
    let deployment: any
    try {
      deployment = await withDeadline(c.apps.readNamespacedDeployment({ name: 'velero', namespace: VELERO_NAMESPACE }))
    } catch (err) {
      if (!isNotFound(err)) throw err
      // A Velero deployed in another namespace or under another name is another's:
      // installing ours beside it would rewrite the CRDs they share.
      const others: any = await withDeadline(c.apps.listDeploymentForAllNamespaces({ labelSelector: 'app.kubernetes.io/name=velero', limit: 5 }))
      const present: VeleroPresence = (others?.items ?? []).length > 0 ? 'foreign' : 'absent'
      return { present, ready: false, version: null, location: null } as VeleroDetection
    }
    const image: string = deployment?.spec?.template?.spec?.containers?.find((x: any) => x?.name === 'velero')?.image ?? ''
    // A tag after the last colon; an image pinned by digest says no version.
    const version = image.includes('@') || !image.includes(':') ? null : image.slice(image.lastIndexOf(':') + 1)
    const ready = num(deployment?.status?.readyReplicas) > 0
    let ours = false
    try {
      const secret: any = await withDeadline(c.core.readNamespacedSecret({ name: VELERO_SECRET, namespace: VELERO_NAMESPACE }))
      ours = secret?.metadata?.labels?.[MANAGED_BY_LABEL] === MANAGED_BY
    } catch (err) {
      if (!isNotFound(err)) throw err
    }
    let location: VeleroDetection['location'] = null
    try {
      const bsl: any = await withDeadline(c.custom.getNamespacedCustomObject({ group: GROUP, version: VERSION, namespace: VELERO_NAMESPACE, plural: 'backupstoragelocations', name: LOCATION }))
      location = { phase: String(bsl?.status?.phase ?? 'Unknown'), message: bsl?.status?.message ?? null }
    } catch (err) {
      if (!isNotFound(err)) throw err
    }
    return { present: ours ? 'proxcenter' : 'foreign', ready, version, location } as VeleroDetection
  })
}

/**
 * Writes the Secret holding the S3 keys (key `cloud`, the AWS plugin's
 * credentials file), creating the namespace first, privileged for the node
 * agent's host paths. A Secret of that name ProxCenter did not write is a conflict.
 */
export async function writeVeleroSecret(input: BuildKubeClientInput, credentialsFile: string): Promise<OpResult<{ created: boolean }> & { conflict?: boolean }> {
  const c = clients(input)
  if (!c) return { ok: false, errorCode: 'config' }
  // A namespace a project holds is its members' to read: the keys never go
  // there (the name is reserved now; a project may have taken it before).
  if (await projectOfNamespace(input.clusterId, VELERO_NAMESPACE)) return { ok: false, conflict: true }
  try {
    try {
      await withDeadline(c.core.readNamespace({ name: VELERO_NAMESPACE }))
    } catch (err) {
      if (!isNotFound(err)) throw err
      await withDeadline(c.core.createNamespace({ body: { metadata: { name: VELERO_NAMESPACE, labels: { [PSA_ENFORCE]: 'privileged', [MANAGED_BY_LABEL]: MANAGED_BY } } } }))
    }
    const body = {
      apiVersion: 'v1', kind: 'Secret', type: 'Opaque',
      metadata: { name: VELERO_SECRET, namespace: VELERO_NAMESPACE, labels: { [MANAGED_BY_LABEL]: MANAGED_BY } },
      stringData: { [VELERO_SECRET_KEY]: credentialsFile },
    }
    let existing: any = null
    try {
      existing = await withDeadline(c.core.readNamespacedSecret({ name: VELERO_SECRET, namespace: VELERO_NAMESPACE }))
    } catch (err) {
      if (!isNotFound(err)) throw err
    }
    if (!existing) {
      await withDeadline(c.core.createNamespacedSecret({ namespace: VELERO_NAMESPACE, body }))
      return { ok: true, value: { created: true } }
    }
    if (existing.metadata?.labels?.[MANAGED_BY_LABEL] !== MANAGED_BY) return { ok: false, conflict: true }
    await withDeadline(c.core.replaceNamespacedSecret({
      name: VELERO_SECRET, namespace: VELERO_NAMESPACE, body: { ...body, metadata: { ...body.metadata, resourceVersion: existing.metadata?.resourceVersion } },
    }))
    return { ok: true, value: { created: false } }
  } catch (err) {
    return { ok: false, errorCode: classifyK8sError(err) }
  }
}

export interface VeleroBackup {
  name: string
  phase: string
  namespaces: string[]
  startedAt: string | null
  completedAt: string | null
  expiresAt: string | null
  errors: number
  warnings: number
  itemsDone: number
  itemsTotal: number
  /** The schedule that took it, null for one taken on demand. */
  schedule: string | null
}

/** Every object of a kind, page after page (the API sorts by name, so a first page alone drops the newest of a schedule), up to LIST_MAX. */
const list = async (c: NonNullable<ReturnType<typeof clients>>, plural: string): Promise<any[]> => {
  const items: any[] = []
  let next: string | undefined
  do {
    const r: any = await withDeadline(c.custom.listNamespacedCustomObject({ group: GROUP, version: VERSION, namespace: VELERO_NAMESPACE, plural, limit: LIST_CAP, ...(next ? { _continue: next } : {}) }))
    items.push(...((r?.items ?? []) as any[]))
    next = r?.metadata?.continue || undefined
  } while (next && items.length < LIST_MAX)
  return items
}
const newestFirst = <T extends { startedAt: string | null; name: string }>(a: T, b: T) => (b.startedAt ?? '').localeCompare(a.startedAt ?? '') || a.name.localeCompare(b.name)

export function listBackups(input: BuildKubeClientInput): Promise<OpResult<VeleroBackup[]>> {
  return guard(input, async c => (await list(c, 'backups')).map(backupOf).filter(b => b.name).sort(newestFirst))
}

/** One backup by its name; null when the cluster does not have it. */
export function getBackup(input: BuildKubeClientInput, name: string): Promise<OpResult<VeleroBackup | null>> {
  return guard(input, async c => {
    try {
      return backupOf(await withDeadline<any>(c.custom.getNamespacedCustomObject({ group: GROUP, version: VERSION, namespace: VELERO_NAMESPACE, plural: 'backups', name })))
    } catch (err) {
      if (isNotFound(err)) return null
      throw err
    }
  })
}

function backupOf(o: any): VeleroBackup {
  return {
    name: String(o?.metadata?.name ?? ''),
    phase: String(o?.status?.phase ?? 'New'),
    namespaces: strings(o?.spec?.includedNamespaces),
    startedAt: o?.status?.startTimestamp ?? null,
    completedAt: o?.status?.completionTimestamp ?? null,
    expiresAt: o?.status?.expiration ?? null,
    errors: num(o?.status?.errors),
    warnings: num(o?.status?.warnings),
    itemsDone: num(o?.status?.progress?.itemsBackedUp),
    itemsTotal: num(o?.status?.progress?.totalItems),
    schedule: o?.metadata?.labels?.[SCHEDULE_LABEL] ?? null,
  }
}

const backupSpec = (namespaces: string[], ttlHours: number) => ({ includedNamespaces: namespaces, ttl: ttl(ttlHours), defaultVolumesToFsBackup: true, storageLocation: LOCATION })
const meta = (name: string, extra: Record<string, unknown> = {}) => ({ name, namespace: VELERO_NAMESPACE, labels: { [MANAGED_BY_LABEL]: MANAGED_BY }, ...extra })

/** A backup now of the namespaces asked, their volumes by file. */
export function createBackup(input: BuildKubeClientInput, b: { name: string; namespaces: string[]; ttlHours: number }): Promise<OpResult<{ created: true }>> {
  return guard(input, async c => {
    await withDeadline(c.custom.createNamespacedCustomObject({
      group: GROUP, version: VERSION, namespace: VELERO_NAMESPACE, plural: 'backups',
      body: { apiVersion: 'velero.io/v1', kind: 'Backup', metadata: meta(b.name), spec: backupSpec(b.namespaces, b.ttlHours) },
    }))
    return { created: true as const }
  })
}

/**
 * Asks Velero to delete a backup with its data on the storage. Deleting the
 * Backup object itself would not: Velero syncs it back from the bucket.
 */
export function requestBackupDeletion(input: BuildKubeClientInput, backup: string): Promise<OpResult<{ requested: true }>> {
  return guard(input, async c => {
    await withDeadline(c.custom.createNamespacedCustomObject({
      group: GROUP, version: VERSION, namespace: VELERO_NAMESPACE, plural: 'deletebackuprequests',
      body: { apiVersion: 'velero.io/v1', kind: 'DeleteBackupRequest', metadata: { generateName: `${backup.slice(0, 50)}-`, namespace: VELERO_NAMESPACE, labels: { [MANAGED_BY_LABEL]: MANAGED_BY } }, spec: { backupName: backup } },
    }))
    return { requested: true as const }
  })
}

export interface VeleroSchedule {
  name: string
  cron: string
  namespaces: string[]
  ttlHours: number | null
  paused: boolean
  lastBackup: string | null
}

export function listSchedules(input: BuildKubeClientInput): Promise<OpResult<VeleroSchedule[]>> {
  return guard(input, async c => (await list(c, 'schedules')).map(o => ({
    name: String(o?.metadata?.name ?? ''),
    cron: String(o?.spec?.schedule ?? ''),
    namespaces: strings(o?.spec?.template?.includedNamespaces),
    ttlHours: hoursOf(o?.spec?.template?.ttl),
    paused: o?.spec?.paused === true,
    lastBackup: o?.status?.lastBackup ?? null,
  })).filter(s => s.name).sort((a, b) => a.name.localeCompare(b.name)))
}

/** Creates a schedule, or replaces it (its version kept, so a concurrent change is refused). */
export function upsertSchedule(input: BuildKubeClientInput, s: { name: string; cron: string; namespaces: string[]; ttlHours: number; paused: boolean }): Promise<OpResult<{ created: boolean }>> {
  return guard(input, async c => {
    const ref = { group: GROUP, version: VERSION, namespace: VELERO_NAMESPACE, plural: 'schedules' }
    const spec = { schedule: s.cron, paused: s.paused, template: backupSpec(s.namespaces, s.ttlHours) }
    let existing: any = null
    try {
      existing = await withDeadline(c.custom.getNamespacedCustomObject({ ...ref, name: s.name }))
    } catch (err) {
      if (!isNotFound(err)) throw err
    }
    if (!existing) {
      await withDeadline(c.custom.createNamespacedCustomObject({ ...ref, body: { apiVersion: 'velero.io/v1', kind: 'Schedule', metadata: meta(s.name), spec } }))
      return { created: true }
    }
    // The Schedule kind has no status subresource: a replace without its
    // status would forget the last backup and run one out of turn.
    await withDeadline(c.custom.replaceNamespacedCustomObject({
      ...ref, name: s.name,
      body: { apiVersion: 'velero.io/v1', kind: 'Schedule', metadata: meta(s.name, { resourceVersion: existing?.metadata?.resourceVersion }), spec, ...(existing?.status ? { status: existing.status } : {}) },
    }))
    return { created: false }
  })
}

/** Deletes a schedule; the backups it took stay until they expire or are deleted. */
export function deleteSchedule(input: BuildKubeClientInput, name: string): Promise<OpResult<{ deleted: true }>> {
  return guard(input, async c => {
    await withDeadline(c.custom.deleteNamespacedCustomObject({ group: GROUP, version: VERSION, namespace: VELERO_NAMESPACE, plural: 'schedules', name }))
    return { deleted: true as const }
  })
}

export interface VeleroRestore {
  name: string
  backup: string
  phase: string
  namespaces: string[]
  mapping: Record<string, string>
  startedAt: string | null
  completedAt: string | null
  errors: number
  warnings: number
}

export function listRestores(input: BuildKubeClientInput): Promise<OpResult<VeleroRestore[]>> {
  return guard(input, async c => (await list(c, 'restores')).map(o => ({
    name: String(o?.metadata?.name ?? ''),
    backup: String(o?.spec?.backupName ?? ''),
    phase: String(o?.status?.phase ?? 'New'),
    namespaces: strings(o?.spec?.includedNamespaces),
    mapping: (o?.spec?.namespaceMapping && typeof o.spec.namespaceMapping === 'object' ? o.spec.namespaceMapping : {}) as Record<string, string>,
    startedAt: o?.status?.startTimestamp ?? null,
    completedAt: o?.status?.completionTimestamp ?? null,
    errors: num(o?.status?.errors),
    warnings: num(o?.status?.warnings),
  })).filter(r => r.name).sort(newestFirst))
}

/** Restores namespaces of a backup, under new names when mapped, their volumes included. */
export function createRestore(input: BuildKubeClientInput, r: { name: string; backup: string; namespaces: string[]; mapping: Record<string, string> }): Promise<OpResult<{ created: true }>> {
  return guard(input, async c => {
    await withDeadline(c.custom.createNamespacedCustomObject({
      group: GROUP, version: VERSION, namespace: VELERO_NAMESPACE, plural: 'restores',
      body: { apiVersion: 'velero.io/v1', kind: 'Restore', metadata: meta(r.name), spec: { backupName: r.backup, includedNamespaces: r.namespaces, namespaceMapping: r.mapping, restorePVs: true } },
    }))
    return { created: true as const }
  })
}

/** The namespaces a backup can take, sorted; Velero's own is left out. */
export function listNamespaceNames(input: BuildKubeClientInput): Promise<OpResult<string[]>> {
  return guard(input, async c => {
    const r: any = await withDeadline(c.core.listNamespace({ limit: LIST_CAP }))
    return ((r?.items ?? []) as any[]).map(n => String(n?.metadata?.name ?? '')).filter(n => n && n !== VELERO_NAMESPACE).sort((a, b) => a.localeCompare(b))
  })
}
