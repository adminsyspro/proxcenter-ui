import { describe, it, expect } from 'vitest'
import lab from './__fixtures__/lab-k3s.json'
import {
  FLUX_RECONCILE_ANNOTATION, SUSPENDED_AUTOMATED_ANNOTATION,
  actionPatch, argoAutoSync, buildDetail, buildRows, fluxSourceOf, isGitOpsAction, isGitOpsKind, isNamespaceName, isObjectName,
  parseInventoryId, shortRevision, suspendedAutomated, type ListedObjects,
} from './model'

// Objects read on the lab cluster (Argo CD v3.6.3, Flux 2 source-controller v1.10.2), trimmed.
const listed = lab as unknown as ListedObjects
const obj = (kind: keyof typeof lab, name: string): any => structuredClone((lab as any)[kind].find((o: any) => o.metadata.name === name))
const NOW = new Date('2026-11-29T20:00:00.000Z')

describe('buildRows on real Argo CD and Flux objects', () => {
  const rows = buildRows(listed)
  const row = (kind: string, name: string) => rows.find(r => r.kind === kind && r.name === name)!

  it('reads an automated, synced Application', () => {
    expect(row('Application', 'guestbook')).toMatchObject({
      tool: 'argocd', namespace: 'argocd', sync: 'synced', health: 'healthy', autoSync: true, suspended: false,
      source: 'https://github.com/argoproj/argocd-example-apps.git', path: 'guestbook', targetRevision: 'HEAD',
      revision: '8088f4c', destination: 'in-cluster / gitops-guestbook', targetNamespace: 'gitops-guestbook',
      actions: ['sync', 'suspend'],
    })
  })
  it('gives a failed comparison its message and no applied revision', () => {
    const r = row('Application', 'broken-path')
    expect(r.sync).toBe('unknown')
    expect(r.revision).toBeUndefined()
    expect(r.message).toMatch(/app path does not exist/)
    expect(r.actions).toEqual(['sync'])
  })
  it('counts an ApplicationSet generated applications and an AppProject attached ones', () => {
    expect(row('ApplicationSet', 'kustomize-envs')).toMatchObject({ sync: 'none', health: 'healthy', count: 2, path: 'kustomize-guestbook', actions: [] })
    expect(row('AppProject', 'team-a')).toMatchObject({ sync: 'none', health: 'none', count: 2, message: 'Team A applications', actions: [] })
  })
  it('reads Flux objects from their Ready condition, the source URL resolved', () => {
    expect(row('Kustomization', 'podinfo')).toMatchObject({
      tool: 'flux', sync: 'synced', health: 'healthy', source: 'https://github.com/stefanprodan/podinfo', path: './kustomize',
      revision: 'master@c3f3b68', destination: 'gitops-podinfo', actions: ['sync', 'suspend'],
    })
    expect(row('Kustomization', 'podinfo-broken')).toMatchObject({ sync: 'failed', health: 'degraded' })
    expect(row('Kustomization', 'podinfo-broken').message).toMatch(/path not found/)
    expect(row('HelmRelease', 'podinfo-helm')).toMatchObject({ source: 'HelmRepository/podinfo', path: 'podinfo', targetRevision: '6.x', revision: '6.17.0', destination: 'gitops-podinfo-helm' })
    expect(row('GitRepository', 'podinfo')).toMatchObject({ source: 'https://github.com/stefanprodan/podinfo', targetRevision: 'master', revision: 'master@c3f3b68' })
    expect(row('GitRepository', 'private-missing')).toMatchObject({ sync: 'failed', health: 'degraded' })
  })
  it('sorts by tool, namespace and name', () => {
    expect(rows.map(r => r.tool)).toEqual([...rows.map(r => r.tool)].sort())
    expect(rows[0].tool).toBe('argocd')
  })
})

describe('row states beyond the lab', () => {
  it('marks a suspended Flux object, which only resumes', () => {
    const k = obj('Kustomization', 'podinfo')
    k.spec.suspend = true
    const [r] = buildRows({ Kustomization: [k] })
    expect(r).toMatchObject({ suspended: true, health: 'suspended', actions: ['resume'] })
  })
  it('reads a reconciling and a stalled Flux object', () => {
    const k = obj('Kustomization', 'podinfo')
    k.status.conditions = [{ type: 'Ready', status: 'Unknown' }, { type: 'Reconciling', status: 'True' }]
    expect(buildRows({ Kustomization: [k] })[0]).toMatchObject({ sync: 'unknown', health: 'progressing' })
    k.status.conditions = [{ type: 'Stalled', status: 'True' }]
    expect(buildRows({ Kustomization: [k] })[0]).toMatchObject({ sync: 'failed', health: 'degraded' })
    k.status = {}
    expect(buildRows({ Kustomization: [k] })[0]).toMatchObject({ sync: 'unknown', health: 'unknown' })
  })
  it('offers resume to an Application suspended from ProxCenter or disabled by Argo CD 3', () => {
    const a = obj('Application', 'guestbook')
    delete a.spec.syncPolicy.automated
    expect(buildRows({ Application: [a] })[0].actions).toEqual(['sync'])
    a.metadata.annotations = { [SUSPENDED_AUTOMATED_ANNOTATION]: '{"prune":true}' }
    expect(buildRows({ Application: [a] })[0]).toMatchObject({ suspended: true, autoSync: false, actions: ['sync', 'resume'] })
    const b = obj('Application', 'guestbook')
    b.spec.syncPolicy.automated.enabled = false
    expect(argoAutoSync(b)).toBe(false)
    expect(buildRows({ Application: [b] })[0].actions).toEqual(['sync', 'resume'])
  })
  it('does not offer a sync while one runs', () => {
    const a = obj('Application', 'guestbook')
    a.status.operationState.phase = 'Running'
    expect(buildRows({ Application: [a] })[0]).toMatchObject({ operating: true, actions: ['suspend'] })
    const b = obj('Application', 'guestbook')
    b.operation = { sync: {} }
    delete b.status.operationState.finishedAt
    expect(buildRows({ Application: [b] })[0].operating).toBe(true)
  })
  it('reads multi-source applications, named destinations and failed operations', () => {
    const a = obj('Application', 'guestbook')
    a.spec.sources = [{ repoURL: 'https://charts.example/x', chart: 'web', targetRevision: '1.2.3' }]
    delete a.spec.source
    a.spec.destination = { name: 'prod', namespace: 'web' }
    a.status.sync = { status: 'OutOfSync', revisions: ['1.2.3'] }
    a.status.operationState = { phase: 'Failed', message: 'one or more objects failed', finishedAt: '2026-11-29T19:00:00Z' }
    a.status.health = { status: 'Degraded' }
    expect(buildRows({ Application: [a] })[0]).toMatchObject({
      source: 'https://charts.example/x', path: 'web', targetRevision: '1.2.3', revision: '1.2.3', destination: 'prod / web',
      sync: 'out_of_sync', health: 'degraded', message: 'one or more objects failed', updatedAt: '2026-11-29T19:00:00Z',
    })
  })
  it('reads an ApplicationSet without health from its conditions', () => {
    const s = obj('ApplicationSet', 'kustomize-envs')
    delete s.status.health
    expect(buildRows({ ApplicationSet: [s] })[0].health).toBe('healthy')
    s.status.conditions = [{ type: 'ErrorOccurred', status: 'True', message: 'bad template' }]
    expect(buildRows({ ApplicationSet: [s] })[0]).toMatchObject({ health: 'degraded', message: 'bad template' })
    s.status = {}
    expect(buildRows({ ApplicationSet: [s] })[0].health).toBe('unknown')
  })
  it('names a Flux source it could not resolve by kind and name, and reads an OCI chart reference', () => {
    const h = obj('HelmRelease', 'podinfo-helm')
    delete h.spec.chart
    h.spec.chartRef = { kind: 'OCIRepository', name: 'podinfo' }
    h.status.history = []
    expect(buildRows({ HelmRelease: [h] })[0]).toMatchObject({ source: 'OCIRepository/podinfo', revision: '6.17.0' })
  })
})

describe('buildDetail', () => {
  it('lists an Application resources and history, newest first', () => {
    const d = buildDetail('Application', obj('Application', 'guestbook'))
    expect(d.resources[0]).toMatchObject({ kind: expect.any(String), name: expect.any(String) })
    expect(d.history[0]).toMatchObject({ revision: '8088f4c', by: expect.any(String) })
  })
  it('reads the Flux inventory, history and last handled reconcile', () => {
    const k = obj('Kustomization', 'podinfo')
    k.status.lastHandledReconcileAt = '2026-11-29T18:14:14.746Z'
    const d = buildDetail('Kustomization', k)
    expect(d.resources).toContainEqual({ kind: 'Deployment', name: 'podinfo', namespace: 'gitops-podinfo' })
    expect(d.history[0]).toMatchObject({ revision: 'master@c3f3b68', status: 'ReconciliationSucceeded' })
    expect(d.lastHandledReconcileAt).toBe('2026-11-29T18:14:14.746Z')
    expect(d.conditions[0]).toMatchObject({ type: 'Ready', status: 'True' })
    const h = buildDetail('HelmRelease', obj('HelmRelease', 'podinfo-helm'))
    expect(h.history[0]).toMatchObject({ revision: '6.17.0 v1', status: 'deployed' })
    expect(buildDetail('GitRepository', obj('GitRepository', 'podinfo'))).toMatchObject({ resources: [], history: [] })
  })
  it('gives an AppProject its repositories, destinations and applications', () => {
    const d = buildDetail('AppProject', obj('AppProject', 'team-a'), (lab as any).Application)
    expect(d.sourceRepos).toEqual(['https://github.com/argoproj/argocd-example-apps.git'])
    expect(d.destinations).toEqual(['in-cluster / gitops-*'])
    expect(d.row.count).toBe(2)
  })
})

describe('actionPatch', () => {
  it('syncs an Application with its own sync options and retry, guarded by resourceVersion', () => {
    const a = obj('Application', 'guestbook-manual')
    a.spec.syncPolicy.retry = { limit: 2 }
    const p = actionPatch('Application', a, 'sync', NOW)
    expect(p).toEqual({
      ok: true,
      patch: {
        metadata: { resourceVersion: a.metadata.resourceVersion },
        operation: {
          initiatedBy: { username: 'proxcenter' },
          info: [{ name: 'Reason', value: 'Sync requested from ProxCenter' }],
          sync: { syncStrategy: { hook: {} }, syncOptions: ['CreateNamespace=true'] },
          retry: { limit: 2 },
        },
      },
    })
  })
  it('refuses a sync while one runs, and an action the object does not offer', () => {
    const a = obj('Application', 'guestbook')
    a.status.operationState.phase = 'Running'
    expect(actionPatch('Application', a, 'sync', NOW)).toEqual({ ok: false, error: 'busy' })
    expect(actionPatch('Application', obj('Application', 'guestbook'), 'resume', NOW)).toEqual({ ok: false, error: 'not_allowed' })
    expect(actionPatch('AppProject', obj('AppProject', 'team-a'), 'sync', NOW)).toEqual({ ok: false, error: 'not_allowed' })
  })
  it('suspends an Application keeping its policy, and resumes it from there', () => {
    const a = obj('Application', 'guestbook')
    const s = actionPatch('Application', a, 'suspend', NOW)
    expect(s.ok && s.patch).toEqual({
      metadata: { resourceVersion: a.metadata.resourceVersion, annotations: { [SUSPENDED_AUTOMATED_ANNOTATION]: '{"prune":true,"selfHeal":true}' } },
      spec: { syncPolicy: { automated: null } },
    })
    delete a.spec.syncPolicy.automated
    a.metadata.annotations = { [SUSPENDED_AUTOMATED_ANNOTATION]: '{"prune":true,"selfHeal":true,"evil":"x"}' }
    const r = actionPatch('Application', a, 'resume', NOW)
    expect(r.ok && r.patch.spec).toEqual({ syncPolicy: { automated: { prune: true, selfHeal: true } } })
    expect(r.ok && r.patch.metadata.annotations).toEqual({ [SUSPENDED_AUTOMATED_ANNOTATION]: null })
  })
  it('resumes an Application disabled by Argo CD 3 through its enabled flag', () => {
    const a = obj('Application', 'guestbook')
    a.spec.syncPolicy.automated.enabled = false
    const r = actionPatch('Application', a, 'resume', NOW)
    expect(r.ok && r.patch.spec).toEqual({ syncPolicy: { automated: { enabled: true } } })
  })
  it('asks Flux for a reconcile, a suspend and a resume', () => {
    const k = obj('Kustomization', 'podinfo')
    const rv = k.metadata.resourceVersion
    expect(actionPatch('Kustomization', k, 'sync', NOW)).toEqual({ ok: true, patch: { metadata: { resourceVersion: rv, annotations: { [FLUX_RECONCILE_ANNOTATION]: NOW.toISOString() } } } })
    expect(actionPatch('Kustomization', k, 'suspend', NOW)).toEqual({ ok: true, patch: { metadata: { resourceVersion: rv }, spec: { suspend: true } } })
    k.spec.suspend = true
    expect(actionPatch('Kustomization', k, 'sync', NOW)).toEqual({ ok: false, error: 'not_allowed' })
    expect(actionPatch('Kustomization', k, 'resume', NOW)).toEqual({
      ok: true, patch: { metadata: { resourceVersion: rv, annotations: { [FLUX_RECONCILE_ANNOTATION]: NOW.toISOString() } }, spec: { suspend: false } },
    })
  })
})

describe('helpers', () => {
  it('shortens revisions', () => {
    expect(shortRevision('master@sha1:c3f3b68445ea37cc5370a2625ae800b2174bdaf6')).toBe('master@c3f3b68')
    expect(shortRevision('sha256:1d82d8e34bebfdf2e22dd3e')).toBe('1d82d8e')
    expect(shortRevision('8088f4c0d970abb09e250248cc97e35623447cb5')).toBe('8088f4c')
    expect(shortRevision('6.17.0')).toBe('6.17.0')
    expect(shortRevision('')).toBeUndefined()
    expect(shortRevision(42)).toBeUndefined()
  })
  it('parses Flux inventory ids, cluster-scoped ones included', () => {
    expect(parseInventoryId('gitops-podinfo_podinfo_apps_Deployment')).toEqual({ kind: 'Deployment', name: 'podinfo', namespace: 'gitops-podinfo' })
    expect(parseInventoryId('_gitops-podinfo__Namespace')).toEqual({ kind: 'Namespace', name: 'gitops-podinfo' })
    expect(parseInventoryId('bad')).toBeNull()
    expect(parseInventoryId(3)).toBeNull()
  })
  it('keeps only the known booleans of a kept automated policy', () => {
    const a = { metadata: { annotations: { [SUSPENDED_AUTOMATED_ANNOTATION]: '{"prune":false,"allowEmpty":true,"x":1}' } } }
    expect(suspendedAutomated(a)).toEqual({ prune: false, allowEmpty: true })
    expect(suspendedAutomated({ metadata: { annotations: { [SUSPENDED_AUTOMATED_ANNOTATION]: 'not json' } } })).toBeNull()
    expect(suspendedAutomated({ metadata: { annotations: { [SUSPENDED_AUTOMATED_ANNOTATION]: '[1]' } } })).toBeNull()
    expect(suspendedAutomated({})).toBeNull()
  })
  it('finds the source a Flux sync refreshes first', () => {
    expect(fluxSourceOf('Kustomization', obj('Kustomization', 'podinfo'))).toEqual({ kind: 'GitRepository', namespace: 'flux-system', name: 'podinfo' })
    expect(fluxSourceOf('HelmRelease', obj('HelmRelease', 'podinfo-helm'))).toEqual({ kind: 'HelmChart', namespace: 'flux-system', name: 'flux-system-podinfo-helm' })
    const h = obj('HelmRelease', 'podinfo-helm')
    delete h.status.helmChart
    h.spec.chartRef = { kind: 'OCIRepository', name: 'podinfo', namespace: 'apps' }
    expect(fluxSourceOf('HelmRelease', h)).toEqual({ kind: 'OCIRepository', namespace: 'apps', name: 'podinfo' })
    h.spec.chartRef = { kind: 'HelmRepository', name: 'podinfo' }
    expect(fluxSourceOf('HelmRelease', h)).toBeNull()
    expect(fluxSourceOf('GitRepository', obj('GitRepository', 'podinfo'))).toBeNull()
  })
  it('validates kinds, names, namespaces and actions', () => {
    expect(isGitOpsKind('Application')).toBe(true)
    expect(isGitOpsKind('toString')).toBe(false)
    expect(isObjectName('kustomize.dev-1')).toBe(true)
    expect(isObjectName('Bad_Name')).toBe(false)
    expect(isNamespaceName('flux-system')).toBe(true)
    expect(isNamespaceName('a.b')).toBe(false)
    expect(isGitOpsAction('resume')).toBe(true)
    expect(isGitOpsAction('delete')).toBe(false)
  })
})
