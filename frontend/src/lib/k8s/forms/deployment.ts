// The deployment form as data: what it holds, what it refuses, the Kubernetes
// objects it writes (a Deployment and, when asked, its Service, Ingress,
// volume claim and Secret) and how an existing Deployment reads back into it.
// Pure: the dialog and the tests share it, nothing here talks to a cluster.
// The objects go through the YAML review and apply like any other YAML, so
// the server's own checks stay the guard; nothing privileged is written here.

import { parseImageRef } from '../registries/imageRef'
import { parseQuantity } from '../quantity'
import { DEFAULT_REQUESTS, validCpu, validMemory, validNamespaceName } from '../namespaces/spec'

export const SERVICE_TYPES = ['ClusterIP', 'NodePort', 'LoadBalancer'] as const
export type ServiceType = (typeof SERVICE_TYPES)[number]

export const NAME_LABEL = 'app.kubernetes.io/name'
export const MANAGED_BY_LABEL = 'app.kubernetes.io/managed-by'
export const MANAGED_BY = 'proxcenter'

/** Room for the suffixes of the objects named after the application ("-data", "-env") in a 63-character name. */
export const NAME_MAX = 58
export const MAX_REPLICAS = 100
export const MAX_ROWS = 50
/** The requests the form proposes in a namespace with a quota on requests: the ones ProxCenter gives a container that sets none. */
export { DEFAULT_REQUESTS }

export interface PortRow { name: string; containerPort: string; protocol: 'TCP' | 'UDP'; servicePort: string }

/** Where a variable's value comes from: typed here, a key of a ConfigMap or Secret, or a Secret this form creates. */
export type EnvSource = 'value' | 'configMap' | 'secret' | 'newSecret'
export interface EnvRow { name: string; source: EnvSource; value: string; ref: string; key: string }

export type ProbeType = 'none' | 'http' | 'tcp' | 'exec'
export interface ProbeForm { type: ProbeType; path: string; port: string; command: string; initialDelaySeconds: string; periodSeconds: string }

export interface DeployForm {
  name: string
  namespace: string
  image: string
  pullSecret: string
  replicas: string
  ports: PortRow[]
  service: { enabled: boolean; type: ServiceType }
  ingress: { enabled: boolean; className: string; host: string; path: string; tlsSecret: string }
  env: EnvRow[]
  volume: { enabled: boolean; storageClass: string; size: string; mountPath: string }
  resources: { cpuRequest: string; memoryRequest: string; cpuLimit: string; memoryLimit: string }
  readiness: ProbeForm
  liveness: ProbeForm
}

export const emptyProbe = (): ProbeForm => ({ type: 'none', path: '/', port: '', command: '', initialDelaySeconds: '', periodSeconds: '' })
export const emptyPort = (): PortRow => ({ name: '', containerPort: '', protocol: 'TCP', servicePort: '' })
export const emptyEnv = (): EnvRow => ({ name: '', source: 'value', value: '', ref: '', key: '' })

export function emptyForm(namespace = ''): DeployForm {
  return {
    name: '', namespace, image: '', pullSecret: '', replicas: '1',
    ports: [],
    service: { enabled: false, type: 'ClusterIP' },
    ingress: { enabled: false, className: '', host: '', path: '/', tlsSecret: '' },
    env: [],
    volume: { enabled: false, storageClass: '', size: '1Gi', mountPath: '' },
    resources: { cpuRequest: '', memoryRequest: '', cpuLimit: '', memoryLimit: '' },
    readiness: emptyProbe(),
    liveness: emptyProbe(),
  }
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export type FormError =
  | 'required' | 'name' | 'nameTooLong' | 'namespace' | 'image' | 'replicas'
  | 'port' | 'portDuplicate' | 'portName' | 'portNameDuplicate' | 'serviceNeedsPort' | 'serviceType'
  | 'ingressNeedsService' | 'host' | 'path' | 'tlsNeedsHost' | 'objectName'
  | 'envName' | 'envDuplicate' | 'size' | 'mountPath' | 'cpu' | 'memory' | 'limitBelowRequest' | 'requestsRequired'
  | 'probePort' | 'probeCommand' | 'seconds' | 'tooMany'

/** Errors by field path ("name", "ports.0.containerPort", "readiness.port"). */
export type FormErrors = Record<string, FormError>

export const TABS = ['general', 'network', 'environment', 'storage', 'resources', 'health'] as const
export type FormTab = (typeof TABS)[number]

const TAB_OF_PREFIX: Record<string, FormTab> = {
  ports: 'network', service: 'network', ingress: 'network', env: 'environment', volume: 'storage', resources: 'resources', readiness: 'health', liveness: 'health',
}

/** The tab a field path is shown in. */
export function tabOf(path: string): FormTab {
  return TAB_OF_PREFIX[path.split('.')[0]] ?? 'general'
}

// A name a Service takes too: a letter first (RFC 1035), lower case, digits and dashes.
const APP_NAME = /^[a-z]([-a-z0-9]*[a-z0-9])?$/
const OBJECT_NAME = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/
const PORT_NAME = /^(?=.*[a-z])[a-z0-9]([-a-z0-9]*[a-z0-9])?$/
const ENV_NAME = /^[-._a-zA-Z][-._a-zA-Z0-9]*$/
const KEY_NAME = /^[-._a-zA-Z0-9]+$/
const HOST = /^(\*\.)?[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/
const STORAGE_SIZE = /^[1-9]\d*(\.\d+)?(Ki|Mi|Gi|Ti|K|M|G|T)$/
const WHOLE = /^\d+$/

const isPort = (v: string) => WHOLE.test(v) && Number(v) >= 1 && Number(v) <= 65535
const isObjectName = (v: string) => v.length <= 253 && OBJECT_NAME.test(v)

export interface ValidationContext {
  /** The namespace holds a quota on requests: a container without them is refused there. */
  requestsRequired?: boolean
  /** The Service types the caller may ask for on this cluster. */
  serviceTypes?: readonly ServiceType[]
  /** An existing Deployment is edited: its Service, Ingress and volume are not written. */
  edit?: boolean
}

function portErrors(form: DeployForm, errors: FormErrors) {
  const seen = new Set<string>()
  const names = new Set<string>()
  form.ports.forEach((p, i) => {
    const port = p.containerPort.trim()
    if (!port) errors[`ports.${i}.containerPort`] = 'required'
    else if (!isPort(port)) errors[`ports.${i}.containerPort`] = 'port'
    else if (seen.has(`${p.protocol}/${port}`)) errors[`ports.${i}.containerPort`] = 'portDuplicate'
    seen.add(`${p.protocol}/${port}`)
    const name = p.name.trim()
    if (name && (name.length > 15 || !PORT_NAME.test(name))) errors[`ports.${i}.name`] = 'portName'
    else if (name && names.has(name)) errors[`ports.${i}.name`] = 'portNameDuplicate'
    if (name) names.add(name)
    if (p.servicePort.trim() && !isPort(p.servicePort.trim())) errors[`ports.${i}.servicePort`] = 'port'
  })
}

function networkErrors(form: DeployForm, ctx: ValidationContext, errors: FormErrors) {
  portErrors(form, errors)
  if (ctx.edit) return
  if (form.service.enabled && form.ports.length === 0) errors.service = 'serviceNeedsPort'
  else if (form.service.enabled && ctx.serviceTypes && !ctx.serviceTypes.includes(form.service.type)) errors.service = 'serviceType'
  if (!form.ingress.enabled) return
  if (!form.service.enabled) errors.ingress = 'ingressNeedsService'
  const host = form.ingress.host.trim()
  if (host && (host.length > 253 || !HOST.test(host))) errors['ingress.host'] = 'host'
  if (!form.ingress.path.startsWith('/')) errors['ingress.path'] = 'path'
  const tls = form.ingress.tlsSecret.trim()
  if (tls && !host) errors['ingress.tlsSecret'] = 'tlsNeedsHost'
  else if (tls && !isObjectName(tls)) errors['ingress.tlsSecret'] = 'objectName'
  if (form.ingress.className.trim() && !isObjectName(form.ingress.className.trim())) errors['ingress.className'] = 'objectName'
}

function envErrors(form: DeployForm, errors: FormErrors) {
  const names = new Set<string>()
  form.env.forEach((e, i) => {
    const name = e.name.trim()
    if (!name) errors[`env.${i}.name`] = 'required'
    else if (!ENV_NAME.test(name)) errors[`env.${i}.name`] = 'envName'
    else if (names.has(name)) errors[`env.${i}.name`] = 'envDuplicate'
    names.add(name)
    if (e.source === 'configMap' || e.source === 'secret') {
      if (!e.ref.trim()) errors[`env.${i}.ref`] = 'required'
      else if (!isObjectName(e.ref.trim())) errors[`env.${i}.ref`] = 'objectName'
      if (!e.key.trim()) errors[`env.${i}.key`] = 'required'
      else if (!KEY_NAME.test(e.key.trim())) errors[`env.${i}.key`] = 'envName'
    }
    if (e.source === 'newSecret' && !e.value) errors[`env.${i}.value`] = 'required'
  })
}

function volumeErrors(form: DeployForm, ctx: ValidationContext, errors: FormErrors) {
  if (ctx.edit || !form.volume.enabled) return
  if (!STORAGE_SIZE.test(form.volume.size.trim())) errors['volume.size'] = 'size'
  const mount = form.volume.mountPath.trim()
  if (!mount) errors['volume.mountPath'] = 'required'
  else if (!mount.startsWith('/') || mount === '/' || mount.includes(':')) errors['volume.mountPath'] = 'mountPath'
  if (form.volume.storageClass.trim() && !isObjectName(form.volume.storageClass.trim())) errors['volume.storageClass'] = 'objectName'
}

function resourceErrors(form: DeployForm, ctx: ValidationContext, errors: FormErrors) {
  const r = form.resources
  const check = (field: keyof DeployForm['resources'], valid: (v: string) => boolean, code: FormError) => {
    const v = r[field].trim()
    if (v && !valid(v)) errors[`resources.${field}`] = code
  }
  check('cpuRequest', validCpu, 'cpu')
  check('cpuLimit', validCpu, 'cpu')
  check('memoryRequest', validMemory, 'memory')
  check('memoryLimit', validMemory, 'memory')
  if (ctx.requestsRequired) {
    if (!r.cpuRequest.trim()) errors['resources.cpuRequest'] = 'requestsRequired'
    if (!r.memoryRequest.trim()) errors['resources.memoryRequest'] = 'requestsRequired'
  }
  const below = (request: string, limit: string) => {
    const a = parseQuantity(request.trim())
    const b = parseQuantity(limit.trim())
    return !Number.isNaN(a) && !Number.isNaN(b) && b < a
  }
  if (!errors['resources.cpuLimit'] && !errors['resources.cpuRequest'] && below(r.cpuRequest, r.cpuLimit)) errors['resources.cpuLimit'] = 'limitBelowRequest'
  if (!errors['resources.memoryLimit'] && !errors['resources.memoryRequest'] && below(r.memoryRequest, r.memoryLimit)) errors['resources.memoryLimit'] = 'limitBelowRequest'
}

function probeErrors(key: 'readiness' | 'liveness', p: ProbeForm, errors: FormErrors) {
  if (p.type === 'none') return
  if (p.type === 'http' && !p.path.startsWith('/')) errors[`${key}.path`] = 'path'
  if (p.type === 'http' || p.type === 'tcp') {
    const port = p.port.trim()
    if (!port) errors[`${key}.port`] = 'required'
    else if (!isPort(port) && !(port.length <= 15 && PORT_NAME.test(port))) errors[`${key}.port`] = 'probePort'
  }
  if (p.type === 'exec' && !(splitCommand(p.command)?.length)) errors[`${key}.command`] = 'probeCommand'
  if (p.initialDelaySeconds.trim() && !WHOLE.test(p.initialDelaySeconds.trim())) errors[`${key}.initialDelaySeconds`] = 'seconds'
  const period = p.periodSeconds.trim()
  if (period && (!WHOLE.test(period) || Number(period) < 1)) errors[`${key}.periodSeconds`] = 'seconds'
}

/** What the form refuses, by field; empty when it can be written. */
export function validateForm(form: DeployForm, ctx: ValidationContext = {}): FormErrors {
  const errors: FormErrors = {}
  const name = form.name.trim()
  if (!name) errors.name = 'required'
  else if (name.length > NAME_MAX) errors.name = 'nameTooLong'
  else if (!APP_NAME.test(name)) errors.name = 'name'
  if (!form.namespace) errors.namespace = 'required'
  else if (!validNamespaceName(form.namespace)) errors.namespace = 'namespace'
  if (!form.image.trim()) errors.image = 'required'
  else if (!parseImageRef(form.image)) errors.image = 'image'
  if (form.pullSecret.trim() && !isObjectName(form.pullSecret.trim())) errors.pullSecret = 'objectName'
  const replicas = form.replicas.trim()
  if (!WHOLE.test(replicas) || Number(replicas) > MAX_REPLICAS) errors.replicas = 'replicas'
  if (form.ports.length > MAX_ROWS) errors.ports = 'tooMany'
  if (form.env.length > MAX_ROWS) errors.env = 'tooMany'
  networkErrors(form, ctx, errors)
  envErrors(form, errors)
  volumeErrors(form, ctx, errors)
  resourceErrors(form, ctx, errors)
  probeErrors('readiness', form.readiness, errors)
  probeErrors('liveness', form.liveness, errors)
  return errors
}

/** The first tab, in their order, that holds an error. */
export function firstErrorTab(errors: FormErrors): FormTab | null {
  const tabs = new Set(Object.keys(errors).map(tabOf))
  return TABS.find(t => tabs.has(t)) ?? null
}

// ---------------------------------------------------------------------------
// A probe's command line
// ---------------------------------------------------------------------------

/** A command line as its arguments, quotes ('…' and "…") keeping spaces; null on a quote left open. */
export function splitCommand(line: string): string[] | null {
  const out: string[] = []
  let current = ''
  let started = false
  let quote: string | null = null
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
      started = true
    } else if (/\s/.test(ch)) {
      if (started) out.push(current)
      current = ''
      started = false
    } else {
      current += ch
      started = true
    }
  }
  if (quote) return null
  if (started) out.push(current)
  return out
}

/** Arguments as one command line splitCommand reads back, or null when one of them cannot be written so. */
export function joinCommand(argv: readonly string[]): string | null {
  const parts: string[] = []
  for (const arg of argv) {
    if (arg !== '' && !/[\s"']/.test(arg)) parts.push(arg)
    else if (!arg.includes('"')) parts.push(`"${arg}"`)
    else if (!arg.includes("'")) parts.push(`'${arg}'`)
    else return null
  }
  return parts.join(' ')
}

// ---------------------------------------------------------------------------
// Form -> objects
// ---------------------------------------------------------------------------

type Obj = Record<string, any>

/** The names of the objects written with an application. */
export const objectNames = (name: string) => ({ secret: `${name}-env`, claim: `${name}-data`, volume: 'data' })

const numberOrName = (v: string): number | string => (WHOLE.test(v.trim()) ? Number(v.trim()) : v.trim())

function containerPorts(form: DeployForm): Obj[] {
  return form.ports.map(p => ({ ...(p.name.trim() ? { name: p.name.trim() } : {}), containerPort: Number(p.containerPort), protocol: p.protocol }))
}

function envEntry(e: EnvRow, secretName: string): Obj {
  const name = e.name.trim()
  if (e.source === 'configMap') return { name, valueFrom: { configMapKeyRef: { name: e.ref.trim(), key: e.key.trim() } } }
  if (e.source === 'secret') return { name, valueFrom: { secretKeyRef: { name: e.ref.trim(), key: e.key.trim() } } }
  if (e.source === 'newSecret') return { name, valueFrom: { secretKeyRef: { name: secretName, key: name } } }
  return { name, value: e.value }
}

function resourcesOf(form: DeployForm): Obj | null {
  const r = form.resources
  const requests = { ...(r.cpuRequest.trim() ? { cpu: r.cpuRequest.trim() } : {}), ...(r.memoryRequest.trim() ? { memory: r.memoryRequest.trim() } : {}) }
  const limits = { ...(r.cpuLimit.trim() ? { cpu: r.cpuLimit.trim() } : {}), ...(r.memoryLimit.trim() ? { memory: r.memoryLimit.trim() } : {}) }
  const out = { ...(Object.keys(requests).length ? { requests } : {}), ...(Object.keys(limits).length ? { limits } : {}) }
  return Object.keys(out).length ? out : null
}

const HANDLERS = ['httpGet', 'tcpSocket', 'exec', 'grpc'] as const

/** The probe the form describes, laid over `was` so what the form does not show (thresholds, headers) stays. */
function probeOf(p: ProbeForm, was?: Obj): Obj | null {
  if (p.type === 'none') return null
  const out: Obj = { ...(was ?? {}) }
  for (const h of HANDLERS) delete out[h]
  if (p.type === 'http') out.httpGet = { ...(was?.httpGet ?? {}), path: p.path, port: numberOrName(p.port) }
  else if (p.type === 'tcp') out.tcpSocket = { ...(was?.tcpSocket ?? {}), port: numberOrName(p.port) }
  else out.exec = { command: splitCommand(p.command) ?? [] }
  const timing = (key: 'initialDelaySeconds' | 'periodSeconds') => {
    const v = p[key].trim()
    if (v) out[key] = Number(v)
    else delete out[key]
  }
  timing('initialDelaySeconds')
  timing('periodSeconds')
  return out
}

/** A Proxmox volume is attached to one node at a time: with one, a single replica, replaced and not rolled. */
export const singleReplica = (form: DeployForm) => form.volume.enabled

/** The replicas written: the form's, one with a volume. */
export const replicasOf = (form: DeployForm) => (singleReplica(form) ? 1 : Number(form.replicas))

function servicePorts(form: DeployForm): Obj[] {
  const named = form.ports.length > 1
  return form.ports.map(p => {
    const port = Number(p.containerPort)
    const name = p.name.trim() || (named ? `${p.protocol.toLowerCase()}-${port}` : '')
    return { ...(name ? { name } : {}), port: p.servicePort.trim() ? Number(p.servicePort) : port, targetPort: port, protocol: p.protocol }
  })
}

export interface WriteOptions {
  /**
   * The caller may not open ports on the nodes (its cluster keeps NodePort
   * from project members): a LoadBalancer Service is written without the node
   * ports Kubernetes would otherwise allocate for it.
   */
  noNodePorts?: boolean
}

/**
 * The objects of an application, in the order they are applied: its Secret
 * and volume claim, the Deployment, then its Service and Ingress. The form is
 * taken as valid (validateForm).
 */
export function toObjects(form: DeployForm, options: WriteOptions = {}): Obj[] {
  const name = form.name.trim()
  const names = objectNames(name)
  const labels = { [NAME_LABEL]: name, [MANAGED_BY_LABEL]: MANAGED_BY }
  const metadata = (n: string) => ({ name: n, namespace: form.namespace, labels: { ...labels } })
  const objects: Obj[] = []

  const secretRows = form.env.filter(e => e.source === 'newSecret')
  if (secretRows.length) {
    objects.push({ apiVersion: 'v1', kind: 'Secret', metadata: metadata(names.secret), type: 'Opaque', stringData: Object.fromEntries(secretRows.map(e => [e.name.trim(), e.value])) })
  }
  if (form.volume.enabled) {
    objects.push({
      apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: metadata(names.claim),
      spec: {
        accessModes: ['ReadWriteOnce'],
        ...(form.volume.storageClass.trim() ? { storageClassName: form.volume.storageClass.trim() } : {}),
        resources: { requests: { storage: form.volume.size.trim() } },
      },
    })
  }

  const ports = containerPorts(form)
  const resources = resourcesOf(form)
  const readiness = probeOf(form.readiness)
  const liveness = probeOf(form.liveness)
  const container: Obj = {
    name,
    image: form.image.trim(),
    ...(ports.length ? { ports } : {}),
    ...(form.env.length ? { env: form.env.map(e => envEntry(e, names.secret)) } : {}),
    ...(resources ? { resources } : {}),
    ...(readiness ? { readinessProbe: readiness } : {}),
    ...(liveness ? { livenessProbe: liveness } : {}),
    ...(form.volume.enabled ? { volumeMounts: [{ name: names.volume, mountPath: form.volume.mountPath.trim() }] } : {}),
  }
  objects.push({
    apiVersion: 'apps/v1', kind: 'Deployment', metadata: metadata(name),
    spec: {
      replicas: replicasOf(form),
      ...(singleReplica(form) ? { strategy: { type: 'Recreate' } } : {}),
      selector: { matchLabels: { [NAME_LABEL]: name } },
      template: {
        metadata: { labels: { ...labels } },
        spec: {
          ...(form.pullSecret.trim() ? { imagePullSecrets: [{ name: form.pullSecret.trim() }] } : {}),
          containers: [container],
          ...(form.volume.enabled ? { volumes: [{ name: names.volume, persistentVolumeClaim: { claimName: names.claim } }] } : {}),
        },
      },
    },
  })

  if (form.service.enabled) {
    const svcPorts = servicePorts(form)
    const closed = options.noNodePorts && form.service.type === 'LoadBalancer' ? { allocateLoadBalancerNodePorts: false } : {}
    objects.push({ apiVersion: 'v1', kind: 'Service', metadata: metadata(name), spec: { type: form.service.type, ...closed, selector: { [NAME_LABEL]: name }, ports: svcPorts } })
    if (form.ingress.enabled) {
      const host = form.ingress.host.trim()
      const tls = form.ingress.tlsSecret.trim()
      objects.push({
        apiVersion: 'networking.k8s.io/v1', kind: 'Ingress', metadata: metadata(name),
        spec: {
          ...(form.ingress.className.trim() ? { ingressClassName: form.ingress.className.trim() } : {}),
          ...(tls ? { tls: [{ hosts: [host], secretName: tls }] } : {}),
          rules: [{
            ...(host ? { host } : {}),
            http: { paths: [{ path: form.ingress.path, pathType: 'Prefix', backend: { service: { name, port: { number: svcPorts[0].port } } } }] },
          }],
        },
      })
    }
  }
  return objects
}

// ---------------------------------------------------------------------------
// Deployment -> form (editing)
// ---------------------------------------------------------------------------

/** Who else writes the Deployment: its next sync puts back what a form edit changed. */
export type ManagedBy = 'helm' | 'flux' | 'argocd'

export function managedBy(obj: Obj): ManagedBy | null {
  const labels: Obj = obj?.metadata?.labels ?? {}
  const annotations: Obj = obj?.metadata?.annotations ?? {}
  if (labels['kustomize.toolkit.fluxcd.io/name'] || labels['helm.toolkit.fluxcd.io/name']) return 'flux'
  if (labels['argocd.argoproj.io/instance'] || annotations['argocd.argoproj.io/tracking-id']) return 'argocd'
  if (labels[MANAGED_BY_LABEL] === 'Helm' || annotations['meta.helm.sh/release-name']) return 'helm'
  return null
}

/**
 * What of an existing Deployment the form cannot show faithfully: those parts
 * are read only there, and edited in the YAML. The form edits the first
 * container; the others are left as they are.
 */
export interface EditLocks {
  /** Ports the form cannot show (a host port, a protocol other than TCP and UDP). */
  network: boolean
  /** Variables the form cannot show (envFrom, a field or resource reference). */
  env: boolean
  /** A probe the form cannot show (gRPC, several handlers). */
  health: boolean
  /** Several image pull secrets. */
  pullSecret: boolean
  /** Volumes other than the one claim the form writes. */
  volumes: boolean
  containers: number
  initContainers: number
}

const str = (v: unknown) => (v === undefined || v === null ? '' : String(v))

function portRow(p: Obj): PortRow | null {
  const protocol = p?.protocol ?? 'TCP'
  if (p?.hostPort || p?.hostIP || (protocol !== 'TCP' && protocol !== 'UDP')) return null
  return { name: str(p.name), containerPort: str(p.containerPort), protocol, servicePort: '' }
}

function envRow(e: Obj): EnvRow | null {
  const base = { name: str(e?.name), value: '', ref: '', key: '' }
  const from = e?.valueFrom
  if (!from) return { ...base, source: 'value', value: str(e?.value) }
  const keys = Object.keys(from)
  if (keys.length !== 1) return null
  if (from.configMapKeyRef) return { ...base, source: 'configMap', ref: str(from.configMapKeyRef.name), key: str(from.configMapKeyRef.key) }
  if (from.secretKeyRef) return { ...base, source: 'secret', ref: str(from.secretKeyRef.name), key: str(from.secretKeyRef.key) }
  return null
}

function probeForm(p: Obj | undefined): ProbeForm | null {
  if (!p) return emptyProbe()
  const handlers = HANDLERS.filter(h => p[h])
  if (handlers.length !== 1 || handlers[0] === 'grpc') return null
  const timing = { initialDelaySeconds: str(p.initialDelaySeconds), periodSeconds: str(p.periodSeconds) }
  if (p.httpGet) return { ...emptyProbe(), type: 'http', path: str(p.httpGet.path) || '/', port: str(p.httpGet.port), ...timing }
  if (p.tcpSocket) return { ...emptyProbe(), type: 'tcp', port: str(p.tcpSocket.port), ...timing }
  const command = Array.isArray(p.exec?.command) ? joinCommand(p.exec.command.map(String)) : null
  return command === null ? null : { ...emptyProbe(), type: 'exec', command, ...timing }
}

/** The one volume claim mounted in the first container, as the form writes it; null otherwise. */
function claimMount(podSpec: Obj, container: Obj): { claim: string; mountPath: string } | null {
  const volumes: Obj[] = Array.isArray(podSpec?.volumes) ? podSpec.volumes : []
  const mounts: Obj[] = Array.isArray(container?.volumeMounts) ? container.volumeMounts : []
  if (volumes.length !== 1 || mounts.length !== 1) return null
  const claim = volumes[0]?.persistentVolumeClaim?.claimName
  if (!claim || mounts[0]?.name !== volumes[0]?.name) return null
  return { claim: str(claim), mountPath: str(mounts[0].mountPath) }
}

/** An existing Deployment as the form shows it, and what of it the form leaves to the YAML. */
export function fromDeployment(obj: Obj): { form: DeployForm; locks: EditLocks; managedBy: ManagedBy | null; claim: string | null } {
  const podSpec: Obj = obj?.spec?.template?.spec ?? {}
  const containers: Obj[] = Array.isArray(podSpec.containers) ? podSpec.containers : []
  const c: Obj = containers[0] ?? {}
  const form = emptyForm(str(obj?.metadata?.namespace))
  form.name = str(obj?.metadata?.name)
  form.image = str(c.image)
  form.replicas = str(obj?.spec?.replicas ?? 1)
  const pullSecrets: Obj[] = Array.isArray(podSpec.imagePullSecrets) ? podSpec.imagePullSecrets : []
  form.pullSecret = str(pullSecrets[0]?.name)

  const ports = (Array.isArray(c.ports) ? c.ports : []).map(portRow)
  const network = ports.some((p: PortRow | null) => p === null)
  form.ports = network ? [] : (ports as PortRow[])

  const env = (Array.isArray(c.env) ? c.env : []).map(envRow)
  const envLocked = env.some((e: EnvRow | null) => e === null) || (Array.isArray(c.envFrom) && c.envFrom.length > 0)
  form.env = envLocked ? [] : (env as EnvRow[])

  form.resources = {
    cpuRequest: str(c.resources?.requests?.cpu), memoryRequest: str(c.resources?.requests?.memory),
    cpuLimit: str(c.resources?.limits?.cpu), memoryLimit: str(c.resources?.limits?.memory),
  }
  const readiness = probeForm(c.readinessProbe)
  const liveness = probeForm(c.livenessProbe)
  form.readiness = readiness ?? emptyProbe()
  form.liveness = liveness ?? emptyProbe()

  const mount = claimMount(podSpec, c)
  const hasVolumes = (Array.isArray(podSpec.volumes) && podSpec.volumes.length > 0) || (Array.isArray(c.volumeMounts) && c.volumeMounts.length > 0)
  if (mount) form.volume = { ...form.volume, enabled: true, mountPath: mount.mountPath, size: '' }

  return {
    form,
    locks: {
      network, env: envLocked, health: readiness === null || liveness === null, pullSecret: pullSecrets.length > 1,
      volumes: hasVolumes && !mount,
      containers: containers.length, initContainers: Array.isArray(podSpec.initContainers) ? podSpec.initContainers.length : 0,
    },
    managedBy: managedBy(obj),
    claim: mount?.claim ?? null,
  }
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** The rows as entries, an entry the form left as it read it kept as it was (what the form does not show stays). */
function mergeRows<R>(rows: R[], was: Obj[], read: (o: Obj) => R | null, build: (r: R) => Obj): Obj[] {
  return rows.map((row, i) => (was[i] && same(read(was[i]), row) ? was[i] : build(row)))
}

function setOrDelete(target: Obj, key: string, value: unknown) {
  if (value === null || value === undefined || (Array.isArray(value) && value.length === 0)) delete target[key]
  else target[key] = value
}

/** The quantities of `side` (requests or limits) the form holds, laid over the others (ephemeral storage, GPUs). */
function mergeQuantities(resources: Obj, side: 'requests' | 'limits', cpu: string, memory: string) {
  const next: Obj = { ...(resources[side] ?? {}) }
  setOrDelete(next, 'cpu', cpu.trim() || null)
  setOrDelete(next, 'memory', memory.trim() || null)
  setOrDelete(resources, side, Object.keys(next).length ? next : null)
}

/**
 * The Deployment as read, with the form's changes laid on it: replicas and,
 * in its first container, the image, ports, variables, resources and probes.
 * Everything else stays as it was read, its selector and its resourceVersion
 * included; what `locks` names is not touched.
 */
export function applyToDeployment(obj: Obj, form: DeployForm, locks: EditLocks): Obj {
  const out: Obj = JSON.parse(JSON.stringify(obj))
  out.spec = out.spec ?? {}
  out.spec.replicas = Number(form.replicas)
  const podSpec: Obj = out.spec.template?.spec
  const c: Obj | undefined = podSpec?.containers?.[0]
  if (!podSpec || !c) return out
  c.image = form.image.trim()
  if (!locks.pullSecret) setOrDelete(podSpec, 'imagePullSecrets', form.pullSecret.trim() ? [{ name: form.pullSecret.trim() }] : null)
  if (!locks.network) {
    setOrDelete(c, 'ports', mergeRows(form.ports, Array.isArray(c.ports) ? c.ports : [], portRow, p => ({ ...(p.name.trim() ? { name: p.name.trim() } : {}), containerPort: Number(p.containerPort), protocol: p.protocol })))
  }
  if (!locks.env) {
    const rows = form.env.filter(e => e.source !== 'newSecret')
    setOrDelete(c, 'env', mergeRows(rows, Array.isArray(c.env) ? c.env : [], envRow, e => envEntry(e, '')))
  }
  const resources: Obj = { ...(c.resources ?? {}) }
  mergeQuantities(resources, 'requests', form.resources.cpuRequest, form.resources.memoryRequest)
  mergeQuantities(resources, 'limits', form.resources.cpuLimit, form.resources.memoryLimit)
  setOrDelete(c, 'resources', Object.keys(resources).length || c.resources ? resources : null)
  if (!locks.health) {
    for (const [key, field] of [['readiness', 'readinessProbe'], ['liveness', 'livenessProbe']] as const) {
      const unchanged = same(probeForm(c[field]), form[key])
      if (!unchanged) setOrDelete(c, field, probeOf(form[key], c[field]))
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// The namespace's quota
// ---------------------------------------------------------------------------

/** What a quota still leaves in a namespace; null where nothing bounds it. */
export interface QuotaRoom { cpu: number | null; memory: number | null; pods: number | null }

export interface QuotaUse { name: string; hard: Record<string, string>; used: Record<string, string> }

const ROOM_KEYS: Record<keyof QuotaRoom, readonly string[]> = { cpu: ['requests.cpu', 'cpu'], memory: ['requests.memory', 'memory'], pods: ['pods', 'count/pods'] }

/** The tightest room the namespace's quotas leave for requests and pods. */
export function quotaRoom(quotas: readonly QuotaUse[]): QuotaRoom {
  const room: QuotaRoom = { cpu: null, memory: null, pods: null }
  for (const q of quotas) {
    for (const key of Object.keys(ROOM_KEYS) as (keyof QuotaRoom)[]) {
      for (const resource of ROOM_KEYS[key]) {
        if (q.hard?.[resource] === undefined) continue
        const hard = parseQuantity(q.hard[resource])
        const used = parseQuantity(q.used?.[resource] ?? '0')
        if (Number.isNaN(hard)) continue
        const left = Math.max(0, hard - (Number.isNaN(used) ? 0 : used))
        room[key] = room[key] === null ? left : Math.min(room[key], left)
      }
    }
  }
  return room
}

/** Whether a quota of the namespace counts requests: a container without them is refused there. */
export function quotaCountsRequests(quotas: readonly QuotaUse[]): boolean {
  return quotas.some(q => [...ROOM_KEYS.cpu, ...ROOM_KEYS.memory].some(r => q.hard?.[r] !== undefined))
}

/** What the application asks of the quota: its replicas times its container's requests. */
export function quotaAsk(form: DeployForm): { cpu: number; memory: number; pods: number } {
  const replicas = WHOLE.test(form.replicas.trim()) ? replicasOf(form) : 0
  const amount = (v: string) => {
    const n = parseQuantity(v.trim())
    return Number.isNaN(n) ? 0 : n
  }
  return { cpu: replicas * amount(form.resources.cpuRequest), memory: replicas * amount(form.resources.memoryRequest), pods: replicas }
}

/**
 * The resources the application asks more of than the quota leaves. `current`
 * is what it already holds there (an edit): only what it adds counts.
 */
export function quotaShortfall(form: DeployForm, room: QuotaRoom, current?: { cpu: number; memory: number; pods: number }): (keyof QuotaRoom)[] {
  const ask = quotaAsk(form)
  const out: (keyof QuotaRoom)[] = []
  for (const key of ['cpu', 'memory', 'pods'] as const) {
    const left = room[key]
    if (left === null) continue
    // A hair of tolerance: 3 x 0.1 CPU is not more than 0.3.
    if (ask[key] - (current?.[key] ?? 0) > left + 1e-9) out.push(key)
  }
  return out
}
