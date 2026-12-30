import { describe, expect, it } from 'vitest'
import { isolatingPolicies } from '../traffic/policies'
import { isolationPolicy } from './isolation'
import { presetPolicy } from './presets'
import { appProtection, bands, byProject, cell, explainCell, inboundState, matrixPage, pageCount, protectedPercent, type NamespaceLabels } from './matrix'

const ns = (name: string, labels: Record<string, string> = {}): NamespaceLabels => ({ name, labels })
const A1 = ns('a1', { team: 'a' })
const A2 = ns('a2', { team: 'a' })
const B = ns('b', { team: 'b' })
const KS = ns('kube-system')
const policy = (name: string, namespace: string, spec: Record<string, any>) => ({ metadata: { name, namespace }, spec: { podSelector: {}, policyTypes: ['Ingress'], ...spec } })

describe('network matrix', () => {
  it('reads every namespace as unfiltered without policies', () => {
    expect(cell(B, 'a1', [])).toBe('unfiltered')
    expect(inboundState('a1', [])).toBe('open')
  })

  it('follows a project isolation: the project and kube-system in, the rest denied', () => {
    const p = isolatingPolicies({ networkPolicies: [isolationPolicy('a1', 'shop', ['a1', 'a2', 'kube-system'])] })
    expect(inboundState('a1', p)).toBe('isolated')
    expect(cell(A2, 'a1', p)).toBe('allowed')
    expect(cell(A1, 'a1', p)).toBe('allowed')
    expect(cell(KS, 'a1', p)).toBe('allowed')
    expect(cell(B, 'a1', p)).toBe('denied')
    expect(cell(A1, 'b', p)).toBe('unfiltered')
  })

  it('reads the presets as curl would: deny all, then the same namespace, the ingress controller in part', () => {
    const write = (preset: any) => {
      const r = presetPolicy({ namespace: 'a1', preset }, { projectNamespaces: ['a1', 'a2'], ingress: [{ namespace: 'kube-system', workload: 'traefik', selector: { app: 'traefik' } }] })
      if (r.ok === false) throw new Error(r.error)
      return r.policy
    }
    const deny = isolatingPolicies({ networkPolicies: [write('deny-all')] })
    expect(cell(A1, 'a1', deny)).toBe('denied')
    const same = isolatingPolicies({ networkPolicies: [write('deny-all'), write('same-namespace'), write('from-ingress')] })
    expect(cell(A1, 'a1', same)).toBe('allowed')
    expect(cell(A2, 'a1', same)).toBe('denied')
    expect(cell(KS, 'a1', same)).toBe('partial')
    const project = isolatingPolicies({ networkPolicies: [write('same-project')] })
    expect(cell(A2, 'a1', project)).toBe('allowed')
  })

  it('reads label selectors, pod selectors, ports, open rules and addresses', () => {
    const p = isolatingPolicies({
      networkPolicies: [
        policy('by-label', 'a1', { ingress: [{ from: [{ namespaceSelector: { matchLabels: { team: 'b' } } }] }] }),
        policy('pods', 'a2', { ingress: [{ from: [{ namespaceSelector: {}, podSelector: { matchLabels: { app: 'x' } } }] }] }),
        policy('ports', 'b', { ingress: [{ ports: [{ port: 80 }] }] }),
        policy('cidr', 'kube-system', { ingress: [{ from: [{ ipBlock: { cidr: '0.0.0.0/0' } }] }] }),
      ],
    })
    expect(cell(B, 'a1', p)).toBe('allowed')
    expect(cell(A2, 'a1', p)).toBe('denied')
    expect(cell(B, 'a2', p)).toBe('partial')
    expect(cell(A1, 'b', p)).toBe('partial')
    expect(cell(A1, 'kube-system', p)).toBe('denied')
  })

  it('says partial when a policy isolates some pods only, unknown for Cilium rules it does not read', () => {
    const some = isolatingPolicies({ networkPolicies: [policy('db', 'a1', { podSelector: { matchLabels: { app: 'db' } }, ingress: [] })] })
    expect(inboundState('a1', some)).toBe('partial')
    expect(cell(B, 'a1', some)).toBe('partial')
    const open = isolatingPolicies({ networkPolicies: [policy('db', 'a1', { podSelector: { matchLabels: { app: 'db' } }, ingress: [{}] })] })
    expect(cell(B, 'a1', open)).toBe('allowed')
    const cilium = isolatingPolicies({
      cilium: [{ metadata: { name: 'c', namespace: 'a1' }, spec: { endpointSelector: {}, ingress: [{}] } }],
      ciliumClusterwide: [{ metadata: { name: 'cw' }, spec: { endpointSelector: { matchLabels: { 'k8s:io.kubernetes.pod.namespace': 'b' } }, ingress: [{}] } }],
    })
    expect(cell(A1, 'a1', cilium)).toBe('unknown')
    expect(cell(A1, 'b', cilium)).toBe('unknown')
    expect(cell(A1, 'a2', cilium)).toBe('unfiltered')
  })

  it('explains a cell: the policies filtering the destination, and those letting the source in', () => {
    const p = isolatingPolicies({
      networkPolicies: [
        isolationPolicy('a1', 'shop', ['a1', 'a2', 'kube-system']),
        policy('web', 'a1', { ingress: [{ from: [{ namespaceSelector: { matchLabels: { team: 'b' } } }], ports: [{ port: 80 }] }] }),
      ],
    })
    expect(explainCell(B, 'a1', p)).toEqual({ cell: 'partial', filtering: ['a1/proxcenter-project-isolation', 'a1/web'], allowing: [{ policy: 'a1/web', whole: false }] })
    expect(explainCell(A2, 'a1', p)).toEqual({ cell: 'allowed', filtering: ['a1/proxcenter-project-isolation', 'a1/web'], allowing: [{ policy: 'a1/proxcenter-project-isolation', whole: true }] })
    expect(explainCell(ns('c'), 'a1', p).allowing).toEqual([])
    expect(explainCell(A1, 'b', p)).toEqual({ cell: 'unfiltered', filtering: [], allowing: [] })
  })

  it('pages the matrix by 30 rows and 30 columns past 30 namespaces', () => {
    const many = Array.from({ length: 45 }, (_, i) => ns(`ns-${String(i).padStart(2, '0')}`))
    expect(pageCount(45)).toBe(2)
    expect(pageCount(0)).toBe(1)
    const first = matrixPage(many, [], 0, 0)
    expect(first.rows).toHaveLength(30)
    expect(first.cols).toHaveLength(30)
    const last = matrixPage(many, [], 1, 1)
    expect(last.rows).toEqual(many.slice(30).map(n => n.name))
    expect(last.cells).toHaveLength(15)
    expect(last.cells[0]).toHaveLength(15)
    expect(last.cells[0][0]).toBe('unfiltered')
  })

  it('orders the namespaces project by project, those outside any project last, and finds the runs of each', () => {
    const p = (name: string, project?: string) => ({ ...ns(name), project: project ? { name: project } : null })
    const ordered = byProject([p('z-free'), p('shop-b', 'shop'), p('a-free'), p('team-x', 'team'), p('shop-a', 'shop')])
    expect(ordered.map(n => n.name)).toEqual(['shop-a', 'shop-b', 'team-x', 'a-free', 'z-free'])
    const of = new Map(ordered.map(n => [n.name, n.project?.name ?? null]))
    expect(bands(ordered.map(n => n.name), n => of.get(n) ?? null)).toEqual([
      { project: 'shop', start: 0, span: 2 }, { project: 'team', start: 2, span: 1 }, { project: null, start: 3, span: 2 },
    ])
    expect(bands([], () => null)).toEqual([])
  })
})

describe('protected applications', () => {
  it('counts per namespace the workloads an ingress policy isolates', () => {
    const p = isolatingPolicies({ networkPolicies: [policy('db', 'a1', { podSelector: { matchLabels: { app: 'db' } }, ingress: [] })] })
    const apps = appProtection(new Map([
      ['a1/db', { labels: ['k8s:app=db'] }],
      ['a1/web', { labels: ['k8s:app=web'] }],
      ['b/api', { labels: [] }],
    ]), p)
    expect(apps.get('a1')).toEqual({ total: 2, protected: 1 })
    expect(apps.get('b')).toEqual({ total: 1, protected: 0 })
    expect(protectedPercent(apps.get('a1'))).toBe(50)
    expect(protectedPercent({ total: 0, protected: 0 })).toBeNull()
    expect(protectedPercent(undefined)).toBeNull()
  })
})
