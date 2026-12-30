// Detail sections of the kinds of moreKinds.ts, merged into the section
// builders of detail.ts. A Secret shows its key names and sizes, never a value.

import type { DetailSection } from '../types'
import { kvSection, row, tableSection } from './detail'
import { DEFAULT_CLASS_ANNOTATION, hpaMetrics, secretKeys, selectorText, type MoreKind } from './moreKinds'

const join = (xs: (string | undefined | null)[]) => xs.filter(Boolean).join(', ')

const bytesText = (n: number) => (n < 1024 ? `${n} B` : `${Math.round(n / 102.4) / 10} KB`)

/** A NetworkPolicy rule's peers and ports, in one line. */
function ruleText(rule: any, peersKey: 'from' | 'to'): string {
  const peers = (rule?.[peersKey] ?? []).map((p: any) => {
    if (p?.ipBlock) return `ip ${p.ipBlock.cidr}${p.ipBlock.except?.length ? ` except ${p.ipBlock.except.join(',')}` : ''}`
    const parts = []
    if (p?.namespaceSelector) parts.push(`ns(${selectorText(p.namespaceSelector) || '*'})`)
    if (p?.podSelector) parts.push(`pods(${selectorText(p.podSelector) || '*'})`)
    return parts.join(' ')
  })
  const ports = (rule?.ports ?? []).map((p: any) => `${p?.protocol ?? 'TCP'}/${p?.port ?? '*'}${p?.endPort ? `-${p.endPort}` : ''}`)
  return `${peers.length ? peers.join(' | ') : '*'} → ${ports.length ? ports.join(', ') : 'all ports'}`
}

/** The detail sections of these kinds, merged into the section builders. */
export const MORE_KIND_SECTIONS: Record<MoreKind, (obj: any) => DetailSection[]> = {
  secret: s => {
    const keys = secretKeys(s)
    const sections = [kvSection('info', row('Type', s?.type ?? ''), row('Immutable', s?.immutable ? 'true' : ''))]
    const table = tableSection('dataKeys', ['key', 'size'], keys.map(k => [k.key, bytesText(k.bytes)]))
    return table ? [...sections, table] : sections
  },
  hpa: h => [kvSection('info',
    row('Target', h?.spec?.scaleTargetRef ? `${h.spec.scaleTargetRef.kind}/${h.spec.scaleTargetRef.name}` : ''),
    row('Min replicas', String(h?.spec?.minReplicas ?? 1)),
    row('Max replicas', String(h?.spec?.maxReplicas ?? '')),
    row('Current replicas', String(h?.status?.currentReplicas ?? 0)),
    row('Desired replicas', String(h?.status?.desiredReplicas ?? 0)),
    row('Metrics', hpaMetrics(h)),
  )],
  pdb: p => [kvSection('info',
    row('Min available', p?.spec?.minAvailable !== undefined ? String(p.spec.minAvailable) : ''),
    row('Max unavailable', p?.spec?.maxUnavailable !== undefined ? String(p.spec.maxUnavailable) : ''),
    row('Selector', selectorText(p?.spec?.selector)),
    row('Healthy', `${p?.status?.currentHealthy ?? 0}/${p?.status?.desiredHealthy ?? 0}`),
    row('Disruptions allowed', String(p?.status?.disruptionsAllowed ?? 0)),
  )],
  networkpolicy: n => {
    const rules = [
      ...(n?.spec?.ingress ?? []).map((r: any) => ['ingress', ruleText(r, 'from')]),
      ...(n?.spec?.egress ?? []).map((r: any) => ['egress', ruleText(r, 'to')]),
    ]
    const info = kvSection('info', row('Pod selector', selectorText(n?.spec?.podSelector) || '*'), row('Policy types', (n?.spec?.policyTypes ?? []).join(', ')))
    const table = tableSection('rules', ['direction', 'rule'], rules)
    return table ? [info, table] : [info]
  },
  storageclass: c => [kvSection('info',
    row('Provisioner', c?.provisioner ?? ''),
    row('Default', c?.metadata?.annotations?.[DEFAULT_CLASS_ANNOTATION] === 'true' ? 'true' : 'false'),
    row('Reclaim policy', c?.reclaimPolicy ?? 'Delete'),
    row('Volume binding mode', c?.volumeBindingMode ?? 'Immediate'),
    row('Allow volume expansion', c?.allowVolumeExpansion ? 'true' : 'false'),
    row('Parameters', Object.entries(c?.parameters ?? {}).map(([k, v]) => `${k}=${v}`).join(', ')),
  )],
  replicaset: r => [kvSection('info',
    row('Ready', `${r?.status?.readyReplicas ?? 0}/${r?.spec?.replicas ?? 0}`),
    row('Selector', selectorText(r?.spec?.selector)),
    row('Images', join((r?.spec?.template?.spec?.containers ?? []).map((c: any) => c?.image))),
  )],
}
