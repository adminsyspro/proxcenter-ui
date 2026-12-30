// How a release being deployed is getting on: its pods, its volumes and the
// latest events of its objects. The work is bounded, and never touches
// Proxmox: one list each of pods, PVCs and events in the release's namespace
// (500 each), and the release's manifest read once for the names it carries.
// A pod is the release's when it carries its instance label, or when its name
// is that of a workload of the manifest followed by a dash (a chart such as
// podinfo does not label its pods). A release not yet written
// (the start of an install) gives empty lists. Each part is read on its own:
// one the cluster refuses (a credential that may list pods but not events)
// is served empty and named in `unread`, the others still show.

import { CoreV1Api } from '@kubernetes/client-node'
import { buildKubeClient, type BuildKubeClientInput } from '@/lib/k8s/server/client'
import { withDeadline } from '@/lib/k8s/server/integrations'
import { getHelmReleaseManifest } from '@/lib/k8s/server/helm'
import { INSTANCE_LABEL, fromClaimTemplate, manifestNames } from './releaseProxmox'

export interface ProgressPod { name: string; phase: string; ready: number; total: number; reason: string | null }
export interface ProgressVolume { name: string; size: string | null; storageClass: string | null; phase: string }
export interface ProgressEvent { time: string | null; type: 'Normal' | 'Warning'; reason: string; message: string }

/** A part of the state the cluster refused or did not answer in time: it is served empty. */
export type UnreadPart = 'pods' | 'volumes' | 'events' | 'manifest'

export interface ReleaseProgress {
  pods: ProgressPod[]
  volumes: ProgressVolume[]
  events: ProgressEvent[]
  /** The parts that could not be read (empty when all were). */
  unread: UnreadPart[]
}

const LIMIT = 500
/** The events shown: the most recent of the release's objects. */
export const PROGRESS_EVENTS = 8
const MESSAGE_MAX = 500

/** Why the first container not ready waits (ContainerCreating, ImagePullBackOff...), or why the pod is not scheduled. */
function podReason(pod: any): string | null {
  const statuses: any[] = Array.isArray(pod?.status?.containerStatuses) ? pod.status.containerStatuses : []
  const waiting = statuses.find(c => !c?.ready)
  const state = waiting?.state
  const reason = state?.waiting?.reason ?? state?.terminated?.reason
  if (typeof reason === 'string' && reason) return reason
  if (statuses.length === 0) {
    const scheduled = (Array.isArray(pod?.status?.conditions) ? pod.status.conditions : []).find((c: any) => c?.type === 'PodScheduled')
    if (scheduled?.status === 'False' && typeof scheduled.reason === 'string') return scheduled.reason
  }
  return null
}

function projectPod(pod: any): ProgressPod {
  const statuses: any[] = Array.isArray(pod?.status?.containerStatuses) ? pod.status.containerStatuses : []
  const containers: any[] = Array.isArray(pod?.spec?.containers) ? pod.spec.containers : []
  return {
    name: String(pod?.metadata?.name ?? ''),
    phase: String(pod?.status?.phase ?? 'Pending'),
    ready: statuses.filter(c => c?.ready === true).length,
    total: Math.max(containers.length, statuses.length),
    reason: podReason(pod),
  }
}

function projectVolume(pvc: any): ProgressVolume {
  const size = pvc?.status?.capacity?.storage ?? pvc?.spec?.resources?.requests?.storage
  const storageClass = pvc?.spec?.storageClassName
  return {
    name: String(pvc?.metadata?.name ?? ''),
    size: typeof size === 'string' && size ? size : null,
    storageClass: typeof storageClass === 'string' && storageClass ? storageClass : null,
    phase: String(pvc?.status?.phase ?? 'Pending'),
  }
}

/** An event's moment: its last occurrence, else when it was emitted or first seen. */
function eventTime(e: any): string | null {
  for (const v of [e?.lastTimestamp, e?.eventTime, e?.series?.lastObservedTime, e?.firstTimestamp, e?.metadata?.creationTimestamp]) {
    if (!v) continue
    const d = v instanceof Date ? v : new Date(String(v))
    if (!Number.isNaN(d.getTime()) && d.getTime() > 0) return d.toISOString()
  }
  return null
}

function projectEvent(e: any): ProgressEvent {
  const message = String(e?.message ?? '')
  return {
    time: eventTime(e),
    type: e?.type === 'Warning' ? 'Warning' : 'Normal',
    reason: String(e?.reason ?? ''),
    message: message.length > MESSAGE_MAX ? `${message.slice(0, MESSAGE_MAX)}…` : message,
  }
}

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name)

/** One part: its value, or null when the cluster refused it or did not answer in time. */
const settle = <T>(p: Promise<T>): Promise<T | null> => p.then(v => v, () => null)

/**
 * A pod of the release: labelled with its instance, or named <workload>-...
 * after a Deployment, StatefulSet, DaemonSet, Job or CronJob of its manifest
 * (the dash keeps podinfo-statut2-... out of podinfo-statut). A pod labelled
 * with another instance is never taken by its name.
 */
export function isReleasePod(pod: any, release: string, workloads: Set<string>): boolean {
  const instance = pod?.metadata?.labels?.[INSTANCE_LABEL]
  if (instance === release) return true
  if (instance !== undefined) return false
  const name = String(pod?.metadata?.name ?? '')
  for (const w of workloads) if (name.startsWith(`${w}-`)) return true
  return false
}

/**
 * Throws when the credentials are unusable or when no list at all could be
 * read (the cluster is unreachable); a release unknown to Helm (manifest
 * not_found) is not a failure, labels and names then decide.
 */
export async function readReleaseProgress(input: BuildKubeClientInput, namespace: string, release: string): Promise<ReleaseProgress> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) throw new Error('cluster credentials unusable')
  const core = built.makeApiClient(CoreV1Api)
  const [pods, pvcs, events, manifest]: any[] = await Promise.all([
    settle(withDeadline(core.listNamespacedPod({ namespace, limit: LIMIT }))),
    settle(withDeadline(core.listNamespacedPersistentVolumeClaim({ namespace, limit: LIMIT }))),
    settle(withDeadline(core.listNamespacedEvent({ namespace, limit: LIMIT }))),
    settle(getHelmReleaseManifest(input, namespace, release)),
  ])
  if (pods === null && pvcs === null && events === null) throw new Error('cluster unreachable')
  const unread: UnreadPart[] = []
  if (pods === null) unread.push('pods')
  if (pvcs === null) unread.push('volumes')
  if (events === null) unread.push('events')
  if (manifest === null || (!manifest.ok && manifest.errorCode !== 'not_found')) unread.push('manifest')
  const names = manifestNames(manifest?.ok ? String(manifest.value ?? '') : '', namespace)

  const podRows = (pods?.items ?? []).filter((p: any) => isReleasePod(p, release, names.workloads)).map(projectPod).filter((p: ProgressPod) => p.name).sort(byName)
  const volumeItems = (pvcs?.items ?? []).filter((pvc: any) => {
    const claim = String(pvc?.metadata?.name ?? '')
    return claim && (pvc?.metadata?.labels?.[INSTANCE_LABEL] === release || names.pvcs.has(claim) || fromClaimTemplate(claim, names.claimTemplates))
  })
  const volumes = volumeItems.map(projectVolume).sort(byName)

  const own = new Set<string>([...names.objects, ...podRows.map((p: ProgressPod) => p.name), ...volumes.map((v: ProgressVolume) => v.name)])
  const ofRelease = (e: any) => {
    const name = String(e?.involvedObject?.name ?? e?.regarding?.name ?? '')
    const ns = e?.involvedObject?.namespace
    return !!name && (ns === undefined || ns === namespace) && (own.has(name) || name === release || name.startsWith(`${release}-`))
  }
  const releaseEvents = (events?.items ?? []).filter(ofRelease).map(projectEvent)
  releaseEvents.sort((a: ProgressEvent, b: ProgressEvent) => (b.time ?? '').localeCompare(a.time ?? ''))
  return { pods: podRows, volumes, events: releaseEvents.slice(0, PROGRESS_EVENTS), unread }
}
