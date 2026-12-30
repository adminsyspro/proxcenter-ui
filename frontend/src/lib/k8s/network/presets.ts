// The common inbound rules the Network tab writes in a namespace, without
// YAML: deny everything, let in the namespace itself, the namespaces of its
// project, the ingress controller, or addresses on some ports. Each is one
// NetworkPolicy of a fixed name that ProxCenter labels as its own. Inbound
// only: nothing here filters what pods send. Pure: the request read, and the
// policy to write.

import { MANAGED_BY, POLICY_LABEL } from '../traffic/policies'
import { namespacesPeer } from './isolation'
import type { IngressController } from './system'

export const PRESETS = ['deny-all', 'same-namespace', 'same-project', 'from-ingress', 'cidr'] as const
export type Preset = (typeof PRESETS)[number]

export const PRESET_PREFIX = 'proxcenter-'
const FIXED_NAMES: Record<Exclude<Preset, 'cidr'>, string> = {
  'deny-all': 'proxcenter-deny-all',
  'same-namespace': 'proxcenter-allow-same-namespace',
  'same-project': 'proxcenter-allow-same-project',
  'from-ingress': 'proxcenter-allow-ingress-controller',
}
/** The name of the "same project" rule: rewritten as the project's namespaces change. */
export const SAME_PROJECT_POLICY_NAME = FIXED_NAMES['same-project']

export interface PortSpec { protocol: 'TCP' | 'UDP'; port: number }

export interface PresetRequest {
  namespace: string
  preset: Preset
  /** For `cidr`: the addresses let in, and the ports (all when none). */
  cidr?: string
  ports?: PortSpec[]
}

export type PresetError = 'invalid_preset' | 'invalid_cidr' | 'invalid_ports'

const MAX_PORTS = 10
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}\/(3[0-2]|[12]?\d)$/
const IPV6 = /^[0-9a-f:]{2,39}\/(12[0-8]|1[01]\d|[1-9]?\d)$/i

/** An IPv4 or IPv6 network in CIDR notation. */
export function validCidr(v: unknown): v is string {
  if (typeof v !== 'string') return false
  if (IPV4.test(v)) return true
  if (!IPV6.test(v)) return false
  const addr = v.slice(0, v.indexOf('/'))
  const doubles = addr.split('::').length - 1
  const groups = addr.split(':').filter(g => g !== '')
  return !addr.includes(':::') && doubles <= 1 && groups.every(g => g.length <= 4) && (doubles === 1 ? groups.length < 8 : groups.length === 8)
}

function readPorts(raw: unknown): PortSpec[] | null {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw) || raw.length > MAX_PORTS) return null
  const out: PortSpec[] = []
  for (const p of raw) {
    const protocol = p?.protocol ?? 'TCP'
    if ((protocol !== 'TCP' && protocol !== 'UDP') || !Number.isInteger(p?.port) || p.port < 1 || p.port > 65535) return null
    if (!out.some(o => o.protocol === protocol && o.port === p.port)) out.push({ protocol, port: p.port })
  }
  return out
}

/** The preset of a request body (its namespace is checked by the route). */
export function parsePreset(body: unknown): { ok: true; value: Omit<PresetRequest, 'namespace'> } | { ok: false; error: PresetError } {
  const b = (body ?? {}) as Record<string, unknown>
  if (!(PRESETS as readonly unknown[]).includes(b.preset)) return { ok: false, error: 'invalid_preset' }
  const preset = b.preset as Preset
  if (preset !== 'cidr') return { ok: true, value: { preset } }
  if (!validCidr(b.cidr)) return { ok: false, error: 'invalid_cidr' }
  const ports = readPorts(b.ports)
  if (!ports) return { ok: false, error: 'invalid_ports' }
  return { ok: true, value: { preset, cidr: b.cidr.toLowerCase(), ports } }
}

/** The policy name of a preset: fixed, or for addresses one per network and ports. */
export function presetName(p: Pick<PresetRequest, 'preset' | 'cidr' | 'ports'>): string {
  if (p.preset !== 'cidr') return FIXED_NAMES[p.preset]
  const net = (p.cidr ?? '').toLowerCase().replaceAll(/[^0-9a-f]+/g, '-').replaceAll(/(^-|-$)/g, '')
  const ports = (p.ports ?? []).map(x => `${x.protocol.toLowerCase()}${x.port}`).join('-')
  return `${PRESET_PREFIX}allow-cidr-${net}${ports ? `-${ports}` : ''}`.slice(0, 253)
}

const CIDR_NAME = /^proxcenter-allow-cidr-[a-z0-9-]{1,200}$/

/**
 * Whether a policy name is one the Network tab writes (and so may remove): its fixed names, or an address rule's
 * as presetName spells it. Never a "/" nor a "." (the name goes into the API path).
 */
export const isPresetName = (name: unknown): name is string => typeof name === 'string'
  && (Object.values(FIXED_NAMES).includes(name) || (CIDR_NAME.test(name) && !name.endsWith('-')))

/** What a preset lets in, beyond the request: the project's namespaces, the ingress controllers. */
export interface PresetContext {
  projectNamespaces?: readonly string[]
  ingress?: readonly IngressController[]
}

export type PresetBuildError = 'not_in_project' | 'no_ingress_controller'

/** The NetworkPolicy a preset writes in its namespace, as the API takes it. */
export function presetPolicy(r: PresetRequest, ctx: PresetContext): { ok: true; policy: Record<string, any> } | { ok: false; error: PresetBuildError } {
  let ingress: Record<string, any>[]
  switch (r.preset) {
    case 'deny-all': ingress = []; break
    case 'same-namespace': ingress = [{ from: [{ podSelector: {} }] }]; break
    case 'same-project':
      if (!ctx.projectNamespaces?.length) return { ok: false, error: 'not_in_project' }
      ingress = [{ from: [namespacesPeer(ctx.projectNamespaces)] }]
      break
    case 'from-ingress':
      if (!ctx.ingress?.length) return { ok: false, error: 'no_ingress_controller' }
      ingress = [{ from: ctx.ingress.map(c => ({ ...namespacesPeer([c.namespace]), podSelector: { matchLabels: { ...c.selector } } })) }]
      break
    default: {
      const ports = (r.ports ?? []).map(p => ({ protocol: p.protocol, port: p.port }))
      ingress = [{ from: [{ ipBlock: { cidr: r.cidr } }], ...(ports.length ? { ports } : {}) }]
    }
  }
  return {
    ok: true,
    policy: {
      apiVersion: 'networking.k8s.io/v1',
      kind: 'NetworkPolicy',
      metadata: { name: presetName(r), namespace: r.namespace, labels: { [POLICY_LABEL]: MANAGED_BY } },
      spec: { podSelector: {}, policyTypes: ['Ingress'], ingress },
    },
  }
}
