// What a workload's pods use besides ConfigMaps: Secrets (by name, never
// read), PersistentVolumeClaims and their volumes down to the Proxmox storage
// when the Proxmox CSI driver holds them, and the autoscaler that sizes it.

import type { K8sTopologyEdge, K8sTopologyResource } from '@/lib/k8s/topologyTypes'

type Obj = Record<string, any>

/** The Proxmox CSI driver; its volume handle reads `region/node/storage/disk`. */
export const PROXMOX_CSI_DRIVER = 'csi.proxmox.sinextra.dev'

export interface RefWorkload {
  id: string; kind: string; name: string; namespace: string; podSpec: Obj
  /** The specs of its pods: a StatefulSet's claims (from volumeClaimTemplates) are named there only. */
  podSpecs?: Obj[]
}

export interface RefsInput {
  workloads: RefWorkload[]
  pods: Obj[]
  pvcs: Obj[]
  pvs: Obj[]
  hpas: Obj[]
  /** Completed in place: the referenced resources and their edges are added. */
  resources: K8sTopologyResource[]
  edges: K8sTopologyEdge[]
  /** The claims could not all be read (RBAC, cap): one not found is unknown, not missing. */
  claimsIncomplete?: boolean
}

const id = (ns: string, kind: string, name: string) => `${ns}/${kind}/${name}`
const arr = (v: unknown): Obj[] => (Array.isArray(v) ? v : [])

function containersOf(spec: Obj): Obj[] {
  return [...arr(spec.containers), ...arr(spec.initContainers), ...arr(spec.ephemeralContainers)]
}

/** Every Secret a pod spec names: env, envFrom, volumes, projected volumes, image pull secrets. */
export function collectSecretNames(spec: Obj): Set<string> {
  const names = new Set<string>()
  const add = (n: unknown) => { if (typeof n === 'string' && n) names.add(n) }
  for (const c of containersOf(spec)) {
    for (const ef of arr(c.envFrom)) add(ef.secretRef?.name)
    for (const e of arr(c.env)) add(e.valueFrom?.secretKeyRef?.name)
  }
  for (const v of arr(spec.volumes)) {
    add(v.secret?.secretName)
    for (const src of arr(v.projected?.sources)) add(src.secret?.name)
    add(v.csi?.nodePublishSecretRef?.name)
    add(v.azureFile?.secretName)
    for (const plugin of [v.cephfs, v.rbd, v.iscsi, v.flexVolume]) add(plugin?.secretRef?.name)
  }
  for (const s of arr(spec.imagePullSecrets)) add(s.name)
  return names
}

/** The claims a pod spec mounts. */
export function collectClaimNames(spec: Obj): Set<string> {
  const names = new Set<string>()
  for (const v of arr(spec.volumes)) {
    const n = v.persistentVolumeClaim?.claimName
    if (typeof n === 'string' && n) names.add(n)
  }
  return names
}

const MISSING_SECRET = /secret "([^"]+)" not found/

/** Per namespace, the Secrets some pod waits for because they do not exist. */
export function missingSecrets(pods: Obj[]): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>()
  for (const p of pods) {
    const ns = p.metadata?.namespace ?? ''
    const statuses = [...arr(p.status?.containerStatuses), ...arr(p.status?.initContainerStatuses)]
    for (const st of statuses) {
      const m = MISSING_SECRET.exec(String(st.state?.waiting?.message ?? ''))
      if (!m) continue
      const set = out.get(ns) ?? new Set<string>()
      set.add(m[1])
      out.set(ns, set)
    }
  }
  return out
}

/** The Proxmox place of a volume of the Proxmox CSI driver; null for any other driver or handle. */
export function parseProxmoxVolumeHandle(driver: string, handle: string): { region: string; node: string; storage: string; disk: string } | null {
  if (driver !== PROXMOX_CSI_DRIVER) return null
  const parts = handle.split('/')
  if (parts.length !== 4 || parts.some(p => !p)) return null
  const [region, node, storage, disk] = parts
  return { region, node, storage, disk }
}

/** The group of a referenced resource: its only user's, or the shared one. */
function groupOfUsers(groups: Set<string>): string {
  return groups.size === 1 ? [...groups][0] : 'shared'
}

interface Users { ns: string; name: string; users: Set<string> }

/** Who uses each Secret and each claim, among the workloads on the graph. */
function collectUsers(workloads: RefWorkload[], onGraph: Map<string, string>): { secrets: Map<string, Users>; claims: Map<string, Users> } {
  const secrets = new Map<string, Users>()
  const claims = new Map<string, Users>()
  const note = (into: Map<string, Users>, key: string, ns: string, name: string, user: string) => {
    const e = into.get(key) ?? { ns, name, users: new Set<string>() }
    e.users.add(user)
    into.set(key, e)
  }
  for (const w of workloads) {
    // A workload folded into another one (a ReplicaSet into its Deployment) is not on the graph.
    if (!onGraph.has(w.id)) continue
    for (const spec of [w.podSpec, ...(w.podSpecs ?? [])]) {
      for (const name of collectSecretNames(spec)) note(secrets, id(w.namespace, 'secret', name), w.namespace, name, w.id)
      for (const name of collectClaimNames(spec)) note(claims, id(w.namespace, 'pvc', name), w.namespace, name, w.id)
    }
  }
  return { secrets, claims }
}

/** The volume a bound claim holds, with its storage (Proxmox when the CSI driver names it). */
function volumeResource(v: Obj, group: string): K8sTopologyResource {
  const vName: string = v.metadata?.name ?? ''
  const vid = id('', 'pv', vName)
  const driver: string = v.spec?.csi?.driver ?? v.spec?.storageClassName ?? ''
  const px = parseProxmoxVolumeHandle(v.spec?.csi?.driver ?? '', v.spec?.csi?.volumeHandle ?? '')
  const vPhase: string = v.status?.phase ?? ''
  const healthy = vPhase === 'Bound' || vPhase === 'Available'
  return {
    id: vid, uid: v.metadata?.uid ?? vid, kind: 'pv', name: vName, groupKey: group,
    healthy, ...(healthy ? {} : { reason: vPhase || 'Unknown' }),
    subline: [v.spec?.capacity?.storage, v.spec?.storageClassName].filter(Boolean).join(' · '),
    storage: { driver, ...(px ? { proxmox: { region: px.region, node: px.node, storage: px.storage } } : {}) },
    detailRef: { kind: 'pv', name: vName },
  }
}

/** A claim, its users' edges, and its volume when bound. */
function linkClaim(cid: string, { ns, name, users }: Users, group: string, c: Obj | undefined, pvByName: Map<string, Obj>, out: Pick<RefsInput, 'resources' | 'edges' | 'claimsIncomplete'>): void {
  if (!c && out.claimsIncomplete) {
    // Not read (RBAC or cap): drawn, but neither healthy nor missing as far as we know.
    out.resources.push({ id: cid, uid: cid, kind: 'pvc', name, namespace: ns, groupKey: group, healthy: true, incomplete: true, detailRef: { kind: 'pvc', namespace: ns, name } })
    for (const u of users) out.edges.push({ source: u, target: cid, rel: 'mounts' })
    return
  }
  const phase: string = c?.status?.phase ?? 'Missing'
  const size = c?.status?.capacity?.storage ?? c?.spec?.resources?.requests?.storage
  const cls = c?.spec?.storageClassName
  out.resources.push({
    id: cid, uid: c?.metadata?.uid ?? cid, kind: 'pvc', name, namespace: ns, groupKey: group,
    healthy: phase === 'Bound', ...(phase === 'Bound' ? {} : { reason: phase }),
    ...(size || cls ? { subline: [size, cls].filter(Boolean).join(' · ') } : {}),
    detailRef: { kind: 'pvc', namespace: ns, name },
  })
  for (const u of users) out.edges.push({ source: u, target: cid, rel: 'mounts' })
  const v = phase === 'Bound' ? pvByName.get(c?.spec?.volumeName ?? '') : undefined
  if (!v) return
  const vol = volumeResource(v, group)
  if (!out.resources.some(r => r.id === vol.id)) out.resources.push(vol)
  out.edges.push({ source: cid, target: vol.id, rel: 'claims' })
}

/** An autoscaler of a workload on the graph, and why it cannot scale. */
function linkAutoscaler(h: Obj, groupById: Map<string, string>, out: Pick<RefsInput, 'resources' | 'edges'>): void {
  const ns: string = h.metadata?.namespace ?? ''
  const ref = h.spec?.scaleTargetRef ?? {}
  const target = id(ns, String(ref.kind ?? '').toLowerCase(), String(ref.name ?? ''))
  const group = groupById.get(target)
  if (!group) return
  const hid = id(ns, 'hpa', h.metadata?.name ?? '')
  const blocked = arr(h.status?.conditions).find(cd => (cd.type === 'AbleToScale' || cd.type === 'ScalingActive') && cd.status === 'False')
  out.resources.push({
    id: hid, uid: h.metadata?.uid ?? hid, kind: 'hpa', name: h.metadata?.name ?? '', namespace: ns, groupKey: group,
    healthy: !blocked, ...(blocked ? { reason: blocked.reason ?? blocked.type } : {}),
    subline: `${h.spec?.minReplicas ?? 1}–${h.spec?.maxReplicas ?? '?'} · ${h.status?.currentReplicas ?? 0}`,
  })
  out.edges.push({ source: hid, target, rel: 'scales' })
}

export function linkPodSpecRefs(input: RefsInput): void {
  const { workloads, pods, pvcs, pvs, hpas, resources, edges } = input
  const groupById = new Map(resources.map(r => [r.id, r.groupKey]))
  const missing = missingSecrets(pods)
  const { secrets, claims } = collectUsers(workloads, groupById)
  const groupOf = (users: Set<string>) => groupOfUsers(new Set([...users].map(u => groupById.get(u)!)))

  for (const [sid, { ns, name, users }] of secrets) {
    const absent = missing.get(ns)?.has(name) ?? false
    resources.push({ id: sid, uid: sid, kind: 'secret', name, namespace: ns, groupKey: groupOf(users), healthy: !absent, ...(absent ? { reason: 'NotFound' } : {}) })
    for (const u of users) edges.push({ source: sid, target: u, rel: 'configures' })
  }

  const pvcByKey = new Map(pvcs.map(c => [id(c.metadata?.namespace ?? '', 'pvc', c.metadata?.name ?? ''), c]))
  const pvByName = new Map(pvs.map(v => [v.metadata?.name ?? '', v]))
  for (const [cid, users] of claims) linkClaim(cid, users, groupOf(users.users), pvcByKey.get(cid), pvByName, input)

  for (const h of hpas) linkAutoscaler(h, groupById, input)
}
