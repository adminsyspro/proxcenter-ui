// What a release holds on Proxmox: the disks the Proxmox CSI driver gave its
// volumes and the addresses of its LoadBalancer Services. The work is bounded:
// one list of PVCs and one of Services in the release's namespace (500 each),
// the release's manifest read once for the names it carries, and one
// detectInfra for the CSI volumes and what is installed.

import { CoreV1Api } from '@kubernetes/client-node'
import { buildKubeClient, type BuildKubeClientInput } from '@/lib/k8s/server/client'
import { withDeadline } from '@/lib/k8s/server/integrations'
import { getHelmReleaseManifest } from '@/lib/k8s/server/helm'
import { manifestDocuments } from './manifestDocs'
import { detectInfra, type Presence } from '@/lib/k8s/infra/detect'
import { getBricks } from '@/lib/k8s/infra/repo'

export interface ReleaseProxmox {
  volumes: { claim: string; size: string; storage: string; volume: string; zone: string }[]
  addresses: { service: string; ip: string | null; ports: string }[]
  csi: Presence
  metallb: Presence
  defaultStorageClass: string | null
}

const LIMIT = 500
export const INSTANCE_LABEL = 'app.kubernetes.io/instance'

/**
 * The names a manifest gives its objects (all of them, its PVCs, its
 * Services, its workloads: the objects whose pods carry their name), and the
 * claim templates of its StatefulSets.
 */
export interface ManifestNames {
  objects: Set<string>
  pvcs: Set<string>
  services: Set<string>
  workloads: Set<string>
  claimTemplates: { statefulSet: string; claim: string }[]
}

/** The kinds whose pods are named <name>-...: Deployment (through its ReplicaSet), StatefulSet, DaemonSet, Job, CronJob (through its Jobs). */
const WORKLOAD_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'Job', 'CronJob'])

function documentObject(doc: any): any {
  if (doc?.errors?.length) return null
  try {
    return doc.toJS()
  } catch {
    return null
  }
}

function addNames(out: ManifestNames, obj: any, namespace: string): void {
  const name = obj?.metadata?.name
  const ns = obj?.metadata?.namespace
  if (typeof name !== 'string' || (ns !== undefined && ns !== namespace)) return
  out.objects.add(name)
  if (WORKLOAD_KINDS.has(obj.kind)) out.workloads.add(name)
  if (obj.kind === 'PersistentVolumeClaim') out.pvcs.add(name)
  else if (obj.kind === 'Service') out.services.add(name)
  else if (obj.kind === 'StatefulSet') {
    for (const t of Array.isArray(obj.spec?.volumeClaimTemplates) ? obj.spec.volumeClaimTemplates : []) {
      if (typeof t?.metadata?.name === 'string') out.claimTemplates.push({ statefulSet: name, claim: t.metadata.name })
    }
  }
}

export function manifestNames(manifest: string, namespace: string): ManifestNames {
  const out: ManifestNames = { objects: new Set(), pvcs: new Set(), services: new Set(), workloads: new Set(), claimTemplates: [] }
  if (!manifest.trim()) return out
  for (const doc of manifestDocuments(manifest)) addNames(out, documentObject(doc), namespace)
  return out
}

/** A StatefulSet's claim is <template>-<statefulset>-<ordinal>. */
export function fromClaimTemplate(pvc: string, templates: ManifestNames['claimTemplates']): boolean {
  return templates.some(t => pvc.startsWith(`${t.claim}-${t.statefulSet}-`) && /^\d+$/.test(pvc.slice(t.claim.length + t.statefulSet.length + 2)))
}

function ports(svc: any): string {
  return (Array.isArray(svc?.spec?.ports) ? svc.spec.ports : []).map((p: any) => `${p?.port}/${p?.protocol ?? 'TCP'}`).join(', ')
}

function firstAddress(svc: any): string | null {
  const first = svc?.status?.loadBalancer?.ingress?.[0]
  return first?.ip ?? first?.hostname ?? null
}

/** Throws when the cluster cannot be read; the manifest alone may be missing (labels then decide). */
export async function readReleaseProxmox(input: BuildKubeClientInput, tenantId: string, clusterId: string, namespace: string, release: string): Promise<ReleaseProxmox> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) throw new Error('cluster credentials unusable')
  const core = built.makeApiClient(CoreV1Api)
  const rows = await getBricks(tenantId, clusterId)
  const [pvcs, services, manifest, detection]: any[] = await Promise.all([
    withDeadline(core.listNamespacedPersistentVolumeClaim({ namespace, limit: LIMIT })),
    withDeadline(core.listNamespacedService({ namespace, limit: LIMIT })),
    getHelmReleaseManifest(input, namespace, release),
    detectInfra(input, rows),
  ])
  const names = manifestNames(manifest?.ok ? String(manifest.value ?? '') : '', namespace)
  const ofRelease = (o: any, named: Set<string>) => o?.metadata?.labels?.[INSTANCE_LABEL] === release || named.has(String(o?.metadata?.name ?? ''))

  const volumes: ReleaseProxmox['volumes'] = []
  for (const pvc of pvcs?.items ?? []) {
    const claim = String(pvc?.metadata?.name ?? '')
    if (!ofRelease(pvc, names.pvcs) && !fromClaimTemplate(claim, names.claimTemplates)) continue
    const v = detection.csiVolumes.find((cv: any) => cv.namespace === namespace && cv.claim === claim)
    if (v) volumes.push({ claim, size: v.size, storage: v.storage, volume: v.volume, zone: v.zone })
  }
  const addresses: ReleaseProxmox['addresses'] = (services?.items ?? [])
    .filter((s: any) => s?.spec?.type === 'LoadBalancer' && ofRelease(s, names.services))
    .map((s: any) => ({ service: String(s.metadata?.name ?? ''), ip: firstAddress(s), ports: ports(s) }))
  return { volumes, addresses, csi: detection.csi, metallb: detection.metallb, defaultStorageClass: detection.defaultClass ?? null }
}
