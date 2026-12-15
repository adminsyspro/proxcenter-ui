// What the cluster already has, read before installing a brick: the Proxmox
// CSI driver, MetalLB and Kyverno (installed by ProxCenter or by hand),
// Gatekeeper (shown, never driven), another load
// balancer, k3s's own ServiceLB, the default StorageClass, the driver's
// volumes and the exposed Services. Each list is bounded; reads run side by
// side under the usual per-call deadline.
import { ApiextensionsV1Api, AppsV1Api, CoreV1Api, CustomObjectsApi, StorageV1Api } from '@kubernetes/client-node'
import { buildKubeClient, type BuildKubeClientInput } from '@/lib/k8s/server/client'
import { withDeadline } from '@/lib/k8s/server/integrations'
import { classifyK8sError } from '@/lib/k8s/server/errors'
import { CSI_DRIVER, ZONE_LABEL, type BrickId } from './bricks'
import type { BrickRow } from './repo'
import { isPveVolume } from './pveWords'

export type Presence = 'absent' | 'proxcenter' | 'foreign'

export interface CsiVolume { pv: string; namespace: string; claim: string; size: string; region: string; zone: string; storage: string; volume: string }

export interface InfraDetection {
  csi: Presence
  metallb: Presence
  kyverno: Presence
  /** OPA Gatekeeper runs: ProxCenter says so and drives none of it. */
  gatekeeper: boolean
  otherLb: 'cilium' | 'kube-vip' | null
  serviceLb: boolean
  defaultClass: string | null
  /** The provisioner of the default class: the Proxmox CSI driver or another one. */
  defaultProvisioner: string | null
  csiVolumes: CsiVolume[]
  lbServices: number
  /** The nodes, their address and the zone label the CSI driver places volumes by. */
  nodes: { name: string; internalIP: string | null; zone?: string }[]
}

const DEFAULT_CLASS = 'storageclass.kubernetes.io/is-default-class'
const LIMIT = 500
/** The kind of policy ProxCenter writes: served by Kyverno 1.14 and later. */
export const KYVERNO_CRD = 'validatingpolicies.policies.kyverno.io'
export const GATEKEEPER_CRD = 'constrainttemplates.templates.gatekeeper.sh'

/** Present and recorded by ProxCenter (whatever its state but pending), or present without a record. */
function presence(found: boolean, brick: BrickId, rows: Pick<BrickRow, 'brick' | 'status'>[]): Presence {
  if (!found) return 'absent'
  return rows.some(r => r.brick === brick && r.status !== 'pending') ? 'proxcenter' : 'foreign'
}

/** k3s runs its ServiceLB unless told `--disable servicelb` (node-args carries the server flags). */
function k3sServiceLb(n: any): boolean {
  if (!String(n?.status?.nodeInfo?.kubeletVersion ?? '').includes('+k3s')) return false
  let args: string[] = []
  try {
    args = JSON.parse(n?.metadata?.annotations?.['k3s.io/node-args'] ?? '[]')
  } catch {
    args = []
  }
  const disabled = args.some((a, i) => (a === '--disable' && args[i + 1]?.split(',').includes('servicelb')) || /^--disable=.*\bservicelb\b/.test(a))
  return !disabled
}

const CILIUM_POOLS = 'ciliumloadbalancerippools.cilium.io'

/**
 * Cilium installs its LoadBalancer IPAM with every release; it hands out
 * addresses (and would race MetalLB) only once a pool exists. One list of at
 * most one pool, in the version the CRD serves, and only when the CRD is there.
 */
async function ciliumHandsOutAddresses(custom: CustomObjectsApi, crd: any): Promise<boolean> {
  if (!crd) return false
  const versions: any[] = crd?.spec?.versions ?? []
  const version = (versions.find(v => v?.storage && v?.served) ?? versions.find(v => v?.served))?.name
  if (!version) return false
  const pools: any = await withDeadline(custom.listClusterCustomObject({ group: 'cilium.io', version, plural: 'ciliumloadbalancerippools', limit: 1 }))
  return (pools?.items ?? []).length > 0
}

function kubeVipServices(ds: any): boolean {
  return (ds?.spec?.template?.spec?.containers ?? []).some((c: any) => (c?.env ?? []).some((e: any) => e?.name === 'svc_enable' && e?.value === 'true'))
}

/**
 * Whether something in the cluster gives a LoadBalancer Service its address:
 * MetalLB, Cilium's pools, kube-vip or k3s's own ServiceLB. Four bounded
 * reads, without the volumes and Services detectInfra lists: enough to offer
 * the Service type in the deployment form or not.
 */
export async function loadBalancerPresent(input: BuildKubeClientInput): Promise<boolean> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) throw new Error('cluster credentials unusable')
  const ext = built.makeApiClient(ApiextensionsV1Api)
  // A CRD the cluster does not have is an answer (404), not a failure.
  const crd = (name: string) => withDeadline(ext.readCustomResourceDefinition({ name })).catch((err: unknown) => {
    if (classifyK8sError(err) === 'not_found') return null
    throw err
  })
  const [nodes, metallb, cilium, daemonsets]: any[] = await Promise.all([
    withDeadline(built.makeApiClient(CoreV1Api).listNode({ limit: LIMIT })),
    crd('ipaddresspools.metallb.io'),
    crd(CILIUM_POOLS),
    withDeadline(built.makeApiClient(AppsV1Api).listNamespacedDaemonSet({ namespace: 'kube-system', limit: LIMIT })),
  ])
  if (metallb || (nodes?.items ?? []).some(k3sServiceLb) || (daemonsets?.items ?? []).some(kubeVipServices)) return true
  return ciliumHandsOutAddresses(built.makeApiClient(CustomObjectsApi), cilium)
}

export async function detectInfra(input: BuildKubeClientInput, rows: Pick<BrickRow, 'brick' | 'status'>[]): Promise<InfraDetection> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) throw new Error('cluster credentials unusable')
  const core = built.makeApiClient(CoreV1Api)
  const storage = built.makeApiClient(StorageV1Api)
  const ext = built.makeApiClient(ApiextensionsV1Api)
  const apps = built.makeApiClient(AppsV1Api)
  const [nodes, pvs, services, drivers, classes, crds, daemonsets]: any[] = await Promise.all([
    withDeadline(core.listNode({ limit: LIMIT })),
    withDeadline(core.listPersistentVolume({ limit: LIMIT })),
    withDeadline(core.listServiceForAllNamespaces({ limit: LIMIT })),
    withDeadline(storage.listCSIDriver({})),
    withDeadline(storage.listStorageClass({})),
    withDeadline(ext.listCustomResourceDefinition({ limit: LIMIT })),
    withDeadline(apps.listNamespacedDaemonSet({ namespace: 'kube-system', limit: LIMIT })),
  ])
  const crdNames = new Set<string>((crds?.items ?? []).map((c: any) => c?.metadata?.name))
  let otherLb: InfraDetection['otherLb'] = null
  if (await ciliumHandsOutAddresses(built.makeApiClient(CustomObjectsApi), (crds?.items ?? []).find((c: any) => c?.metadata?.name === CILIUM_POOLS))) otherLb = 'cilium'
  else if ((daemonsets?.items ?? []).some(kubeVipServices)) otherLb = 'kube-vip'
  const defaultSc = (classes?.items ?? []).find((c: any) => c?.metadata?.annotations?.[DEFAULT_CLASS] === 'true')
  const csiVolumes: CsiVolume[] = (pvs?.items ?? [])
    .filter((pv: any) => pv?.spec?.csi?.driver === CSI_DRIVER)
    .map((pv: any) => {
      const [region = '', zone = '', storageId = '', volume = ''] = String(pv.spec.csi.volumeHandle ?? '').split('/')
      return { pv: String(pv.metadata?.name ?? ''), namespace: String(pv.spec.claimRef?.namespace ?? ''), claim: String(pv.spec.claimRef?.name ?? ''), size: String(pv.spec.capacity?.storage ?? ''), region, zone, storage: storageId, volume }
    })
    // A handle is written by whoever may create a PersistentVolume: only the
    // ones naming a real Proxmox node, storage and volume are the driver's.
    .filter(isPveVolume)
  return {
    csi: presence((drivers?.items ?? []).some((d: any) => d?.metadata?.name === CSI_DRIVER), 'csi', rows),
    metallb: presence(crdNames.has('ipaddresspools.metallb.io'), 'metallb', rows),
    kyverno: presence(crdNames.has(KYVERNO_CRD), 'kyverno', rows),
    gatekeeper: crdNames.has(GATEKEEPER_CRD),
    otherLb,
    serviceLb: (nodes?.items ?? []).some(k3sServiceLb),
    defaultClass: defaultSc?.metadata?.name ?? null,
    defaultProvisioner: defaultSc?.provisioner ? String(defaultSc.provisioner) : null,
    csiVolumes,
    lbServices: (services?.items ?? []).filter((s: any) => s?.spec?.type === 'LoadBalancer').length,
    nodes: (nodes?.items ?? []).map((n: any) => ({
      name: String(n?.metadata?.name ?? ''),
      internalIP: (n?.status?.addresses ?? []).find((a: any) => a?.type === 'InternalIP')?.address ?? null,
      ...(n?.metadata?.labels?.[ZONE_LABEL] ? { zone: String(n.metadata.labels[ZONE_LABEL]) } : {}),
    })),
  }
}
