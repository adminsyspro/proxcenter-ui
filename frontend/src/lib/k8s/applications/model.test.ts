import { describe, expect, it } from 'vitest'
import { buildApplications, envOf, isSystemNamespace, versionOf, type RawLists } from './model'

type Meta = { name: string; namespace?: string; labels?: Record<string, string>; annotations?: Record<string, string>; ownerReferences?: { kind: string; name: string }[] }

const tpl = (labels: Record<string, string>, image = 'nginx:1.27') => ({ metadata: { labels }, spec: { containers: [{ name: 'c', image }] } })
const meta = (m: Meta) => ({ namespace: 'shop', labels: {}, annotations: {}, uid: `uid-${m.name}`, ...m })
const deploy = (m: Meta, ready: number, replicas: number | undefined = 1, podLabels = m.labels ?? {}, image?: string) =>
  ({ metadata: meta(m), spec: { ...(replicas === undefined ? {} : { replicas }), template: tpl(podLabels, image) }, status: { readyReplicas: ready } })
const sts = (m: Meta, ready: number, replicas = 1) => ({ metadata: meta(m), spec: { replicas, template: tpl(m.labels ?? {}) }, status: { readyReplicas: ready } })
const ds = (m: Meta, ready: number, desired: number) => ({ metadata: meta(m), spec: { template: tpl(m.labels ?? {}) }, status: { numberReady: ready, desiredNumberScheduled: desired } })
const cron = (m: Meta, suspend = false) => ({ metadata: meta(m), spec: { suspend, jobTemplate: { spec: { template: tpl(m.labels ?? {}) } } } })
const job = (m: Meta, failed = false) => ({ metadata: meta(m), spec: { template: tpl(m.labels ?? {}) }, status: failed ? { conditions: [{ type: 'Failed', status: 'True' }] } : { succeeded: 1 } })
const svc = (namespace: string, selector?: Record<string, string>) => ({ metadata: { name: 's', namespace }, spec: selector ? { selector } : {} })

const lists = (over: Partial<RawLists>): RawLists => ({ deployments: [], statefulsets: [], daemonsets: [], cronjobs: [], jobs: [], services: [], ...over })

describe('buildApplications grouping', () => {
  it('groups by app.kubernetes.io/instance, then name, then app, then the workload name', () => {
    const apps = buildApplications(lists({
      deployments: [
        deploy({ name: 'web', labels: { 'app.kubernetes.io/instance': 'shop', 'app.kubernetes.io/name': 'web' } }, 1),
        deploy({ name: 'api', labels: { 'app.kubernetes.io/name': 'shop' } }, 1),
        deploy({ name: 'cart', labels: { app: 'cart' } }, 1),
        deploy({ name: 'lonely' }, 1),
      ],
    }))
    expect(apps.map(a => [a.name, a.workloadCounts.deployment])).toEqual([['cart', 1], ['lonely', 1], ['shop', 2]])
    expect(apps.find(a => a.name === 'lonely')?.source).toBe('ungrouped')
    expect(apps.find(a => a.name === 'cart')?.source).toBe('label')
  })

  it('makes one application of the same name in two namespaces, with the worst health', () => {
    const [app] = buildApplications(lists({
      deployments: [
        deploy({ name: 'web', namespace: 'dev', labels: { app: 'web' } }, 2, 2),
        deploy({ name: 'web', namespace: 'staging', labels: { app: 'web' } }, 1, 2),
      ],
    }))
    expect(app.instances.map(i => [i.namespace, i.env, i.health])).toEqual([['dev', 'dev', 'healthy'], ['staging', 'staging', 'degraded']])
    expect(app.health).toBe('degraded')
    expect([app.ready, app.desired]).toEqual([3, 4])
    expect(app.envs).toEqual(['dev', 'staging'])
  })

  it('counts a Job its CronJob created under the CronJob only', () => {
    const [app] = buildApplications(lists({
      cronjobs: [cron({ name: 'backup', labels: { app: 'backup' } })],
      jobs: [job({ name: 'backup-123', labels: { app: 'backup' }, ownerReferences: [{ kind: 'CronJob', name: 'backup' }] })],
    }))
    expect(app.workloadCounts).toEqual({ cronjob: 1 })
    expect(app.class).toBe('job')
  })
})

describe('health', () => {
  it('reads each kind', () => {
    const health = (raw: Partial<RawLists>) => buildApplications(lists(raw))[0].health
    expect(health({ deployments: [deploy({ name: 'a' }, 0, 2)] })).toBe('unhealthy')
    expect(health({ deployments: [deploy({ name: 'a' }, 1, 2)] })).toBe('degraded')
    expect(health({ deployments: [deploy({ name: 'a' }, 0, 0)] })).toBe('idle')
    expect(health({ deployments: [deploy({ name: 'a' }, 1, undefined)] })).toBe('healthy')
    expect(health({ statefulsets: [sts({ name: 'db' }, 0, 1)] })).toBe('unhealthy')
    expect(health({ daemonsets: [ds({ name: 'agent' }, 3, 3)] })).toBe('healthy')
    expect(health({ cronjobs: [cron({ name: 'c' }, true)] })).toBe('idle')
    expect(health({ jobs: [job({ name: 'j' }, true)] })).toBe('unhealthy')
  })

  it('is idle only when every workload is idle', () => {
    const [app] = buildApplications(lists({ deployments: [deploy({ name: 'a', labels: { app: 'x' } }, 0, 0), deploy({ name: 'b', labels: { app: 'x' } }, 1, 1)] }))
    expect(app.health).toBe('healthy')
  })

  it('lists the worst applications first, then by name', () => {
    const apps = buildApplications(lists({ deployments: [deploy({ name: 'b' }, 1), deploy({ name: 'a' }, 1), deploy({ name: 'z' }, 0, 1), deploy({ name: 'y' }, 0, 0)] }))
    expect(apps.map(a => a.name)).toEqual(['z', 'a', 'b', 'y'])
  })
})

describe('source', () => {
  const one = (m: Meta) => buildApplications(lists({ deployments: [deploy(m, 1)] }))[0]

  it('names the Argo CD application, from its label or its tracking annotation', () => {
    expect(one({ name: 'w', labels: { 'argocd.argoproj.io/instance': 'guestbook' } }).instances[0].sourceRef).toEqual({ tool: 'argocd', name: 'guestbook' })
    const a = one({ name: 'w', annotations: { 'argocd.argoproj.io/tracking-id': 'guestbook:apps/Deployment:shop/w' } })
    expect([a.source, a.instances[0].sourceRef]).toEqual(['argocd', { tool: 'argocd', name: 'guestbook' }])
  })

  it('names the Flux object, then the Helm release', () => {
    expect(one({ name: 'w', labels: { 'kustomize.toolkit.fluxcd.io/name': 'apps', 'kustomize.toolkit.fluxcd.io/namespace': 'flux-system' } }).instances[0].sourceRef)
      .toEqual({ tool: 'flux', name: 'apps', namespace: 'flux-system' })
    expect(one({ name: 'w', labels: { 'helm.toolkit.fluxcd.io/name': 'podinfo', 'helm.toolkit.fluxcd.io/namespace': 'flux-system' } }).source).toBe('flux')
    expect(one({ name: 'w', annotations: { 'meta.helm.sh/release-name': 'shop', 'meta.helm.sh/release-namespace': 'shop' } }).instances[0].sourceRef)
      .toEqual({ tool: 'helm', name: 'shop', namespace: 'shop' })
  })

  it('prefers Argo CD over Flux over Helm when several say so', () => {
    expect(one({ name: 'w', labels: { 'argocd.argoproj.io/instance': 'g' }, annotations: { 'meta.helm.sh/release-name': 'r' } }).source).toBe('argocd')
  })
})

describe('class', () => {
  it('is a service when a Service of the same namespace selects its pods', () => {
    const app = (services: any[]) => buildApplications(lists({ deployments: [deploy({ name: 'web', labels: { app: 'web' } }, 1, 1, { app: 'web', tier: 'front' })], services }))[0].class
    expect(app([svc('shop', { app: 'web' })])).toBe('service')
    expect(app([svc('other', { app: 'web' })])).toBe('worker')
    expect(app([svc('shop')])).toBe('worker')
    expect(app([svc('shop', { app: 'web', tier: 'back' })])).toBe('worker')
  })
})

describe('envOf, versionOf, isSystemNamespace', () => {
  it('takes the env label, else a namespace segment', () => {
    expect(envOf({ environment: 'Prod' }, 'x')).toBe('prod')
    expect(envOf({}, 'shop-production')).toBe('prod')
    expect(envOf({}, 'stage-api')).toBe('staging')
    expect(envOf({}, 'shop')).toBeUndefined()
  })

  it('takes the version label, else the image tag', () => {
    expect(versionOf({ 'app.kubernetes.io/version': '1.4.2' }, { containers: [{ image: 'x:9' }] })).toBe('1.4.2')
    expect(versionOf({}, { containers: [{ image: 'registry:5000/team/web:2026.06' }] })).toBe('2026.06')
    expect(versionOf({}, { containers: [{ image: 'web@sha256:abc' }] })).toBeUndefined()
    expect(versionOf({}, { containers: [{ image: 'registry:5000/web' }] })).toBeUndefined()
  })

  it('counts kube-*, *-system and the usual add-ons as system', () => {
    expect(['kube-system', 'flux-system', 'argocd', 'cert-manager'].every(isSystemNamespace)).toBe(true)
    expect(isSystemNamespace('shop')).toBe(false)
  })

  it('marks an application system only when all its instances are', () => {
    const [app] = buildApplications(lists({ deployments: [deploy({ name: 'x', namespace: 'kube-system', labels: { app: 'x' } }, 1), deploy({ name: 'x', namespace: 'shop', labels: { app: 'x' } }, 1)] }))
    expect(app.system).toBe(false)
  })

  it('lists the distinct versions of an application', () => {
    const [app] = buildApplications(lists({
      deployments: [
        deploy({ name: 'web', namespace: 'dev', labels: { app: 'web' } }, 1, 1, { app: 'web' }, 'web:2'),
        deploy({ name: 'web', namespace: 'prod', labels: { app: 'web' } }, 1, 1, { app: 'web' }, 'web:1'),
      ],
    }))
    expect(app.versions).toEqual(['1', '2'])
  })
})

describe('review fixes', () => {
  it('keeps each workload uid, for its events', () => {
    const [app] = buildApplications(lists({ deployments: [deploy({ name: 'web' }, 1)] }))
    expect(app.instances[0].workloads[0].uid).toBe('uid-web')
  })

  it('reads an Argo CD tracking id of an application in any namespace', () => {
    const [app] = buildApplications(lists({ deployments: [deploy({ name: 'w', annotations: { 'argocd.argoproj.io/tracking-id': 'team-a_guestbook:apps/Deployment:shop/w' } }, 1)] }))
    expect(app.instances[0].sourceRef).toEqual({ tool: 'argocd', name: 'guestbook', namespace: 'team-a' })
  })

  it('brings an environment label to the same words as the namespace', () => {
    expect(envOf({ env: 'Production' }, 'x')).toBe('prod')
    expect(envOf({ env: 'blue' }, 'x')).toBe('blue')
  })

  it('never reads an object key such as constructor as an environment', () => {
    expect(envOf({}, 'constructor-tools')).toBeUndefined()
    const apps = buildApplications(lists({ deployments: [deploy({ name: 'w', namespace: 'constructor', labels: { app: 'w', env: 'constructor' } }, 1)] }))
    expect(apps[0].envs).toEqual(['constructor'])
  })
})
