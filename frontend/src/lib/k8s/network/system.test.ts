import { describe, expect, it } from 'vitest'
import { detectSystem, systemNamespaces } from './system'

type W = { labels: string[]; selector: Record<string, string> | null }

describe('system namespaces a project isolation lets in', () => {
  it('finds the ingress controllers (with their selector) and the monitoring stacks by app name', () => {
    const s = detectSystem(new Map<string, W>([
      ['kube-system/traefik', { labels: ['k8s:app.kubernetes.io/name=traefik'], selector: { 'app.kubernetes.io/name': 'traefik' } }],
      ['ingress/ctrl', { labels: ['k8s:app=ingress-nginx'], selector: { app: 'ingress-nginx' } }],
      ['ingress/noselector', { labels: ['k8s:app=ingress-nginx'], selector: null }],
      ['monitoring/prom', { labels: ['k8s:app.kubernetes.io/name=prometheus'], selector: null }],
      ['shop/web', { labels: ['k8s:app=web'], selector: { app: 'web' } }],
    ]))
    expect(s.ingress).toEqual([
      { namespace: 'ingress', workload: 'ctrl', selector: { app: 'ingress-nginx' } },
      { namespace: 'kube-system', workload: 'traefik', selector: { 'app.kubernetes.io/name': 'traefik' } },
    ])
    expect(s.monitoring).toEqual(['monitoring'])
    expect(systemNamespaces(s)).toEqual(['ingress', 'kube-system', 'monitoring'])
  })

  it('never takes a project\'s namespace for a system one, whatever its workloads call themselves', () => {
    const planted = new Map<string, W>([
      ['team-b/fake', { labels: ['k8s:app=prometheus'], selector: { app: 'prometheus' } }],
      ['team-b/proxy', { labels: ['k8s:app=traefik'], selector: { app: 'traefik' } }],
      ['kube-system/traefik', { labels: ['k8s:app=traefik'], selector: { app: 'traefik' } }],
    ])
    const s = detectSystem(planted, new Set(['team-b']))
    expect(s.monitoring).toEqual([])
    expect(s.ingress.map(i => i.namespace)).toEqual(['kube-system'])
    expect(systemNamespaces(s)).toEqual(['kube-system'])
  })

  it('keeps kube-system when the workloads cannot be read', () => {
    expect(detectSystem(null)).toEqual({ ingress: [], monitoring: [] })
    expect(systemNamespaces(detectSystem(null))).toEqual(['kube-system'])
  })
})
