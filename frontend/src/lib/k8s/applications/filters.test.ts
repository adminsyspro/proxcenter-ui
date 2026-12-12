import { describe, expect, it } from 'vitest'
import type { Application, AppInstance } from './model'
import { EMPTY_FILTERS, facetCounts, filterApplications, NO_ENV } from './filters'

const inst = (namespace: string, over: Partial<AppInstance> = {}): AppInstance =>
  ({ namespace, health: 'healthy', ready: 1, desired: 1, versions: [], workloads: [], ...over })
const wl = (name: string, namespace: string) => ({ kind: 'deployment' as const, name, namespace, uid: name, ready: 1, desired: 1, health: 'healthy' as const })
const app = (name: string, over: Partial<Application> = {}): Application => ({
  name, source: 'label', class: 'service', health: 'healthy', system: false, ready: 1, desired: 1,
  envs: [], versions: [], instances: [inst('shop')], workloadCounts: { deployment: 1 }, ...over,
})

const apps = [
  app('web', {
    envs: ['dev', 'prod'], health: 'degraded', ready: 2, desired: 3, workloadCounts: { deployment: 3 },
    instances: [inst('web-dev', { env: 'dev', workloads: [wl('web', 'web-dev'), wl('api', 'web-dev')] }), inst('web-prod', { env: 'prod', health: 'degraded', ready: 1, desired: 2, versions: ['2.1'], workloads: [wl('web', 'web-prod')] })],
  }),
  app('worker', { class: 'worker', source: 'helm' }),
  app('coredns', { system: true, instances: [inst('kube-system')], source: 'ungrouped' }),
  app('broken', { health: 'unhealthy', ready: 0 }),
]

describe('filterApplications', () => {
  it('hides the system applications unless asked', () => {
    expect(filterApplications(apps, EMPTY_FILTERS).map(a => a.name)).toEqual(['web', 'worker', 'broken'])
    expect(filterApplications(apps, { ...EMPTY_FILTERS, system: true }).map(a => a.name)).toContain('coredns')
  })

  it('keeps the values ticked in each facet, all of them when none is', () => {
    expect(filterApplications(apps, { ...EMPTY_FILTERS, health: ['unhealthy', 'degraded'] }).map(a => a.name)).toEqual(['web', 'broken'])
    expect(filterApplications(apps, { ...EMPTY_FILTERS, class: ['worker'], source: ['helm'] }).map(a => a.name)).toEqual(['worker'])
    expect(filterApplications(apps, { ...EMPTY_FILTERS, env: [NO_ENV] }).map(a => a.name)).toEqual(['worker', 'broken'])
    expect(filterApplications(apps, { ...EMPTY_FILTERS, env: ['prod'] }).map(a => a.name)).toEqual(['web'])
  })

  it('searches the name and the namespaces, ignoring case', () => {
    expect(filterApplications(apps, { ...EMPTY_FILTERS, search: 'WEB-PROD' }).map(a => a.name)).toEqual(['web'])
  })

  it('keeps only the instance of the namespace chosen in the explorer, with its own figures', () => {
    const [web] = filterApplications(apps, { ...EMPTY_FILTERS, namespace: 'web-prod' })
    expect(web.instances.map(i => i.namespace)).toEqual(['web-prod'])
    expect([web.health, web.ready, web.desired, web.envs]).toEqual(['degraded', 1, 2, ['prod']])
    expect(filterApplications(apps, { ...EMPTY_FILTERS, namespace: 'nowhere' })).toEqual([])
  })
})

describe('facetCounts', () => {
  it('counts each value over the applications in view, before the facets', () => {
    const c = facetCounts(apps, { ...EMPTY_FILTERS, system: true })
    expect(c.health).toEqual({ degraded: 1, healthy: 2, unhealthy: 1 })
    expect(c.source).toEqual({ label: 2, helm: 1, ungrouped: 1 })
    expect(c.env).toEqual({ dev: 1, prod: 1, [NO_ENV]: 3 })
  })
})

describe('review fixes', () => {
  it('shows the system applications of a system namespace chosen in the explorer', () => {
    expect(filterApplications(apps, { ...EMPTY_FILTERS, namespace: 'kube-system' }).map(a => a.name)).toEqual(['coredns'])
  })

  it('counts the workloads of the chosen namespace only', () => {
    const [web] = filterApplications(apps, { ...EMPTY_FILTERS, namespace: 'web-dev' })
    expect(web.workloadCounts).toEqual({ deployment: 2 })
  })

  it('searches workload names, versions and environments too', () => {
    expect(filterApplications(apps, { ...EMPTY_FILTERS, search: 'api' }).map(a => a.name)).toEqual(['web'])
    expect(filterApplications(apps, { ...EMPTY_FILTERS, search: '2.1' }).map(a => a.name)).toEqual(['web'])
    expect(filterApplications(apps, { ...EMPTY_FILTERS, search: 'prod' }).map(a => a.name)).toEqual(['web'])
  })

  it('counts each facet against the values ticked in the other facets', () => {
    const c = facetCounts(apps, { ...EMPTY_FILTERS, system: true, class: ['worker'] })
    expect(c.health).toEqual({ healthy: 1 })
    expect(c.class).toEqual({ service: 3, worker: 1 })
  })
})
