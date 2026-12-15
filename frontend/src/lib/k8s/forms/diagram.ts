// The diagram of the deployment form: the namespace and what its quota still
// leaves, the objects the form writes and how the traffic goes through them
// (Ingress, Service, the Deployment's pods, the volume they mount), and what
// the Deployment reads (ConfigMaps, Secrets). Read from the form as it is
// typed and from the lists the form already has; nothing here talks to a
// cluster. The dialog draws it, the tests check it.

import { objectNames, replicasOf, type DeployForm, type FormTab, type ProbeForm, type QuotaUse, type ServiceType } from './deployment'
import type { DeployOptions } from './options'

export type PartId = 'ingress' | 'service' | 'deployment' | 'volume'

/** What applying does to an object, as the review says it. */
export type PartAction = 'create' | 'update' | 'unchanged' | 'failed'

interface Part {
  /** The form writes this object; false: drawn dashed, to be added. */
  present: boolean
  /** The tab that holds its settings. */
  tab: FormTab
  /** Something in its settings is wrong. */
  error: boolean
  /** The object's name, to find it in the review. */
  name: string
}

export interface IngressPart extends Part { host: string; path: string; className: string; tls: boolean }
export interface ServicePart extends Part { type: ServiceType; port: string }
export interface DeploymentPart extends Part {
  image: string
  /** Replicas written; null while the field holds no number. */
  replicas: number | null
  probes: { readiness: ProbeForm['type']; liveness: ProbeForm['type'] }
  requests: { cpu: string; memory: string }
  limits: { cpu: string; memory: string }
}
export interface VolumePart extends Part { size: string; className: string; proxmox: boolean; mountPath: string }

export interface DiagramRef {
  kind: 'configmap' | 'secret'
  name: string
  /** Written with the application (the Secret of the values typed in the form). */
  created: boolean
  /** Why the Deployment reads it: variables, or the registry's credentials. */
  use: 'env' | 'pull'
}

/** One line of the namespace's quota: what it counts, used over hard, in Kubernetes units. */
export interface QuotaLine { resource: string; measure: 'cpu' | 'memory' | 'pods'; used: string; hard: string }

/** The links between the parts, with what goes along each: the Service's port, the container's, the mount path. */
export interface DiagramLinks { ingressToService: string; serviceToPods: string; podsToVolume: string }

export interface Diagram {
  namespace: string
  quota: QuotaLine[]
  /** Null when the form does not write it (an edit). */
  ingress: IngressPart | null
  service: ServicePart | null
  deployment: DeploymentPart
  /** Null in an edit without a mounted claim. */
  volume: VolumePart | null
  links: DiagramLinks
  refs: DiagramRef[]
}

/** The settings of each part, by the first segment of an error path ("ports.0.containerPort" is the Service's). */
const PART_OF_PATH: Record<string, PartId> = {
  ingress: 'ingress',
  service: 'service', ports: 'service',
  volume: 'volume',
}

/** The part an error path belongs to: the Deployment unless another part holds that setting. */
export function partOfPath(path: string): PartId {
  return PART_OF_PATH[path.split('.')[0]] ?? 'deployment'
}

export interface DiagramInput {
  form: DeployForm
  /** The cluster's and the namespace's lists; null until read. */
  options?: DeployOptions | null
  /** Paths of the errors shown in the form ("ingress.host"). */
  errorPaths?: Iterable<string>
  /** An existing Deployment is edited: the form writes neither its Service nor its Ingress. */
  edit?: boolean
  /** The claim mounted by the Deployment edited, as read. */
  claim?: string | null
  /** The quota left is not enough: the Deployment's requests are at fault. */
  shortfall?: boolean
}

const trim = (s: string) => s.trim()

/** The quota keys shown, the requests ones first, as ProxCenter's own quota writes them. */
const QUOTA_KEYS: { measure: QuotaLine['measure']; keys: string[] }[] = [
  { measure: 'cpu', keys: ['requests.cpu', 'cpu'] },
  { measure: 'memory', keys: ['requests.memory', 'memory'] },
  { measure: 'pods', keys: ['pods', 'count/pods'] },
]

/** One line per thing counted, from the first quota of the namespace that counts it. */
export function quotaLines(quotas: readonly QuotaUse[]): QuotaLine[] {
  const out: QuotaLine[] = []
  for (const { measure, keys } of QUOTA_KEYS) {
    const hit = quotas.flatMap(q => keys.filter(k => q.hard?.[k] !== undefined).map(k => ({ q, k })))[0]
    if (hit) out.push({ resource: hit.k, measure, used: hit.q.used?.[hit.k] ?? '0', hard: hit.q.hard[hit.k] })
  }
  return out
}

/** The ConfigMaps and Secrets the Deployment reads, each once, the Secret the form creates first. */
function refsOf(form: DeployForm, edit: boolean): DiagramRef[] {
  const refs: DiagramRef[] = []
  const seen = new Set<string>()
  const add = (r: DiagramRef) => {
    const key = `${r.kind}/${r.name}`
    if (!r.name || seen.has(key)) return
    seen.add(key)
    refs.push(r)
  }
  // An edit writes the Deployment alone: no Secret is created there.
  if (!edit && form.env.some(e => e.source === 'newSecret')) add({ kind: 'secret', name: objectNames(trim(form.name) || '…').secret, created: true, use: 'env' })
  for (const e of form.env) {
    if (e.source === 'configMap') add({ kind: 'configmap', name: trim(e.ref), created: false, use: 'env' })
    if (e.source === 'secret') add({ kind: 'secret', name: trim(e.ref), created: false, use: 'env' })
  }
  add({ kind: 'secret', name: trim(form.pullSecret), created: false, use: 'pull' })
  return refs
}

/**
 * The volume the pods mount. An edit knows the claim by name only (its size
 * and class are not in the form), and has none to draw when nothing is mounted.
 */
function volumeOf(form: DeployForm, options: DeployOptions | null, { edit, claim, error }: { edit: boolean; claim: string | null; error: boolean }): VolumePart | null {
  const mountPath = trim(form.volume.mountPath)
  if (edit) return claim ? { present: true, tab: 'storage', error, name: claim, size: '', className: '', proxmox: false, mountPath } : null
  const storageClass = trim(form.volume.storageClass)
  const cls = storageClass ? options?.storageClasses.find(c => c.name === storageClass) : options?.storageClasses.find(c => c.isDefault)
  return {
    present: form.volume.enabled, tab: 'storage', error, name: objectNames(trim(form.name)).claim,
    size: trim(form.volume.size), className: storageClass || cls?.name || '', proxmox: !!cls?.proxmox, mountPath,
  }
}

/**
 * The diagram of the form. An edit draws the Deployment and its volume only
 * (the form does not write the Service and Ingress of an existing
 * application), and the volume only when one is mounted.
 */
export function buildDiagram({ form, options = null, errorPaths = [], edit = false, claim = null, shortfall = false }: DiagramInput): Diagram {
  const wrong = new Set<PartId>([...errorPaths].map(partOfPath))
  if (shortfall) wrong.add('deployment')
  const name = trim(form.name)
  const port = form.ports[0]
  const targetPort = port ? trim(port.containerPort) : ''
  const servicePort = port ? trim(port.servicePort) || targetPort : ''

  const ingressClass = trim(form.ingress.className) || options?.ingressClasses.find(c => c.isDefault)?.name || ''
  const ingress: IngressPart | null = edit ? null : {
    present: form.service.enabled && form.ingress.enabled, tab: 'network', error: wrong.has('ingress'), name,
    host: trim(form.ingress.host), path: trim(form.ingress.path) || '/', className: ingressClass, tls: !!trim(form.ingress.tlsSecret),
  }
  const service: ServicePart | null = edit ? null : {
    present: form.service.enabled, tab: 'network', error: wrong.has('service'), name, type: form.service.type, port: servicePort,
  }
  const replicasText = trim(form.replicas)
  const deployment: DeploymentPart = {
    present: true, tab: 'general', error: wrong.has('deployment'), name,
    image: trim(form.image),
    replicas: /^\d+$/.test(replicasText) || form.volume.enabled ? replicasOf(form) : null,
    probes: { readiness: form.readiness.type, liveness: form.liveness.type },
    requests: { cpu: trim(form.resources.cpuRequest), memory: trim(form.resources.memoryRequest) },
    limits: { cpu: trim(form.resources.cpuLimit), memory: trim(form.resources.memoryLimit) },
  }
  const volume = volumeOf(form, options, { edit, claim, error: wrong.has('volume') })

  return {
    namespace: form.namespace,
    quota: quotaLines(options?.namespace?.quotas ?? []),
    ingress, service, deployment, volume,
    links: {
      ingressToService: ingress?.present && service?.present && servicePort ? `:${servicePort}` : '',
      serviceToPods: service?.present && targetPort ? `:${targetPort}` : '',
      podsToVolume: volume?.present ? trim(form.volume.mountPath) : '',
    },
    refs: refsOf(form, edit),
  }
}

/** The parts drawn, in the order the traffic goes. */
export function partsOf(d: Diagram): { id: PartId; part: Part }[] {
  const all: { id: PartId; part: Part | null }[] = [
    { id: 'ingress', part: d.ingress }, { id: 'service', part: d.service }, { id: 'deployment', part: d.deployment }, { id: 'volume', part: d.volume },
  ]
  return all.filter((p): p is { id: PartId; part: Part } => p.part !== null)
}

/** The kinds of the review results, by part. */
const KIND_OF_PART: Record<PartId, string> = { ingress: 'Ingress', service: 'Service', deployment: 'Deployment', volume: 'PersistentVolumeClaim' }

/** What applying does to each part, from the review's results (by kind and name); absent when the review does not name it. */
export function actionsOf(d: Diagram, results: readonly { kind: string; name: string; action: PartAction }[]): Partial<Record<PartId, PartAction>> {
  const out: Partial<Record<PartId, PartAction>> = {}
  for (const { id, part } of partsOf(d)) {
    const r = results.find(x => x.kind === KIND_OF_PART[id] && x.name === part.name)
    if (r) out[id] = r.action
  }
  return out
}

/** What applying does to the Secret the form creates, from the review's results. */
export function refAction(ref: DiagramRef, results: readonly { kind: string; name: string; action: PartAction }[]): PartAction | undefined {
  if (!ref.created) return undefined
  return results.find(x => x.kind === 'Secret' && x.name === ref.name)?.action
}
