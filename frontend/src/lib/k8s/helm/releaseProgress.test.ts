import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ pods: vi.fn(), pvcs: vi.fn(), events: vi.fn(), manifest: vi.fn(), built: { ok: true } as { ok: boolean } }))
vi.mock('@/lib/k8s/server/client', () => ({
  buildKubeClient: () => (m.built.ok
    ? { ok: true, makeApiClient: () => ({ listNamespacedPod: m.pods, listNamespacedPersistentVolumeClaim: m.pvcs, listNamespacedEvent: m.events }) }
    : { ok: false }),
}))
vi.mock('@/lib/k8s/server/helm', () => ({ getHelmReleaseManifest: (...a: unknown[]) => m.manifest(...a) }))
vi.mock('@/lib/k8s/infra/detect', () => ({ detectInfra: vi.fn() }))
vi.mock('@/lib/k8s/infra/repo', () => ({ getBricks: vi.fn() }))

import { PROGRESS_EVENTS, isReleasePod, readReleaseProgress } from './releaseProgress'

const input: any = { clusterId: 'c1', credentialVersion: 1 }
const INSTANCE = { 'app.kubernetes.io/instance': 'kuma' }
const pod = (name: string, statuses: any[] | undefined, extra: any = {}) => ({
  metadata: { name, labels: INSTANCE },
  spec: { containers: [{ name: 'app' }] },
  status: { phase: 'Pending', ...(statuses ? { containerStatuses: statuses } : {}), ...extra },
})
const pvc = (name: string, labels: Record<string, string> = {}, extra: any = {}) => ({
  metadata: { name, labels }, spec: { storageClassName: 'ceph', resources: { requests: { storage: '4Gi' } } }, status: { phase: 'Pending' }, ...extra,
})
const ev = (name: string, at: string, over: any = {}) => ({
  involvedObject: { kind: 'Pod', name, namespace: 'apps' }, type: 'Normal', reason: 'Pulling', message: `about ${name}`, lastTimestamp: new Date(at), ...over,
})

beforeEach(() => {
  for (const f of [m.pods, m.pvcs, m.events, m.manifest]) f.mockReset()
  m.built.ok = true
  m.pods.mockResolvedValue({ items: [] })
  m.pvcs.mockResolvedValue({ items: [] })
  m.events.mockResolvedValue({ items: [] })
  m.manifest.mockResolvedValue({ ok: false, errorCode: 'not_found' })
})

describe('readReleaseProgress', () => {
  it('a release not written yet: empty lists, not an error; bounded reads of the namespace', async () => {
    expect(await readReleaseProgress(input, 'apps', 'kuma')).toEqual({ pods: [], volumes: [], events: [], unread: [] })
    expect(m.pods).toHaveBeenCalledWith({ namespace: 'apps', limit: 500 })
    expect(m.pvcs).toHaveBeenCalledWith({ namespace: 'apps', limit: 500 })
    expect(m.events).toHaveBeenCalledWith({ namespace: 'apps', limit: 500 })
    expect(m.manifest).toHaveBeenCalledWith(input, 'apps', 'kuma')
  })

  it('pods: phase, ready over total, why the first container not ready waits; an unscheduled pod says why', async () => {
    m.pods.mockResolvedValue({ items: [
      pod('kuma-b', [{ ready: true }, { ready: false, state: { waiting: { reason: 'ImagePullBackOff' } } }], { phase: 'Running' }),
      pod('kuma-a', [{ ready: false, state: { waiting: { reason: 'ContainerCreating' } } }]),
      pod('kuma-c', undefined, { conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable' }] }),
      pod('kuma-d', [{ ready: true }], { phase: 'Running' }),
      pod('kuma-e', [{ ready: false, state: { terminated: { reason: 'Error' } } }]),
      { metadata: {}, status: {} },
    ] })
    const r = await readReleaseProgress(input, 'apps', 'kuma')
    expect(r.pods).toEqual([
      { name: 'kuma-a', phase: 'Pending', ready: 0, total: 1, reason: 'ContainerCreating' },
      { name: 'kuma-b', phase: 'Running', ready: 1, total: 2, reason: 'ImagePullBackOff' },
      { name: 'kuma-c', phase: 'Pending', ready: 0, total: 1, reason: 'Unschedulable' },
      { name: 'kuma-d', phase: 'Running', ready: 1, total: 1, reason: null },
      { name: 'kuma-e', phase: 'Pending', ready: 0, total: 1, reason: 'Error' },
    ])
  })

  it('pods without the instance label (podinfo): named after a workload of the manifest and a dash; a neighbour name is not', async () => {
    m.manifest.mockResolvedValue({ ok: true, value: [
      '---', 'apiVersion: apps/v1', 'kind: Deployment', 'metadata:', '  name: podinfo-statut',
      '---', 'apiVersion: v1', 'kind: Service', 'metadata:', '  name: svc-only',
    ].join('\n') })
    const bare = (name: string, labels: Record<string, string> = {}) => ({ metadata: { name, labels }, spec: { containers: [{ name: 'podinfo' }] }, status: { phase: 'Running', containerStatuses: [{ ready: true }] } })
    m.pods.mockResolvedValue({ items: [
      bare('podinfo-statut-576d8db764-27b2b', { app: 'podinfo-statut' }),
      bare('podinfo-statut2-6c9f8b7d4-x2k4p'),
      bare('podinfo-statut'),
      bare('podinfo-statut-7f8-other', { 'app.kubernetes.io/instance': 'someone-else' }),
      bare('svc-only-abc'),
      bare('stranger-1'),
    ] })
    const r = await readReleaseProgress(input, 'demo-statut', 'podinfo-statut')
    expect(r.pods).toEqual([{ name: 'podinfo-statut-576d8db764-27b2b', phase: 'Running', ready: 1, total: 1, reason: null }])
  })

  it('the union of labelled pods and pods of the manifest\'s workloads, each once; every workload kind counts', async () => {
    m.manifest.mockResolvedValue({ ok: true, value: ['StatefulSet:db', 'DaemonSet:agent', 'Job:migrate', 'CronJob:backup', 'Deployment:web']
      .map(kw => { const [kind, name] = kw.split(':'); return `---\nkind: ${kind}\nmetadata:\n  name: ${name}\n` }).join('') })
    const named = (name: string, labels: Record<string, string> = {}) => ({ metadata: { name, labels }, spec: { containers: [{}] }, status: { phase: 'Running' } })
    m.pods.mockResolvedValue({ items: [
      named('web-5d9c-abcde', INSTANCE),
      named('db-0'),
      named('agent-x7k2p'),
      named('migrate-q8w2z'),
      named('backup-29012345-k2j4h'),
      named('labelled-only', INSTANCE),
      named('dbx-0'),
    ] })
    const r = await readReleaseProgress(input, 'apps', 'kuma')
    expect(r.pods.map(p => p.name)).toEqual(['agent-x7k2p', 'backup-29012345-k2j4h', 'db-0', 'labelled-only', 'migrate-q8w2z', 'web-5d9c-abcde'])
  })

  it('isReleasePod: the label decides first, then the workload name and its dash', () => {
    const w = new Set(['web'])
    expect(isReleasePod({ metadata: { name: 'x', labels: { 'app.kubernetes.io/instance': 'r' } } }, 'r', w)).toBe(true)
    expect(isReleasePod({ metadata: { name: 'web-1', labels: { 'app.kubernetes.io/instance': 'other' } } }, 'r', w)).toBe(false)
    expect(isReleasePod({ metadata: { name: 'web-1' } }, 'r', w)).toBe(true)
    expect(isReleasePod({ metadata: { name: 'webhook-1' } }, 'r', w)).toBe(false)
    expect(isReleasePod({ metadata: { name: 'web' } }, 'r', w)).toBe(false)
    expect(isReleasePod({}, 'r', w)).toBe(false)
  })

  it('volumes of a claim template: <template>-<statefulset>-<ordinal> only; a neighbour StatefulSet or a longer name is not', async () => {
    m.manifest.mockResolvedValue({ ok: true, value: [
      'apiVersion: apps/v1', 'kind: StatefulSet', 'metadata:', '  name: db', 'spec:', '  volumeClaimTemplates:', '    - metadata:', '        name: pg',
    ].join('\n') })
    m.pvcs.mockResolvedValue({ items: [pvc('pg-db-0'), pvc('pg-db-12'), pvc('pg-db2-0'), pvc('pg-db-0-x'), pvc('pg-dbx-1'), pvc('data-db-0')] })
    const r = await readReleaseProgress(input, 'apps', 'kuma')
    expect(r.volumes.map(v => v.name)).toEqual(['pg-db-0', 'pg-db-12'])
  })

  it('volumes: labelled, named by the manifest or from a claim template; the others left out', async () => {
    m.manifest.mockResolvedValue({ ok: true, value: [
      '---', 'apiVersion: v1', 'kind: PersistentVolumeClaim', 'metadata:', '  name: legacy-data',
      '---', 'apiVersion: apps/v1', 'kind: StatefulSet', 'metadata:', '  name: db', 'spec:', '  volumeClaimTemplates:', '    - metadata:', '        name: pg',
    ].join('\n') })
    m.pvcs.mockResolvedValue({ items: [
      pvc('kuma', INSTANCE, { status: { phase: 'Bound', capacity: { storage: '5Gi' } } }),
      pvc('legacy-data'),
      pvc('pg-db-0'),
      pvc('stranger', { 'app.kubernetes.io/instance': 'other' }),
      { metadata: { name: 'bare', labels: INSTANCE } },
    ] })
    const r = await readReleaseProgress(input, 'apps', 'kuma')
    expect(r.volumes).toEqual([
      { name: 'bare', size: null, storageClass: null, phase: 'Pending' },
      { name: 'kuma', size: '5Gi', storageClass: 'ceph', phase: 'Bound' },
      { name: 'legacy-data', size: '4Gi', storageClass: 'ceph', phase: 'Pending' },
      { name: 'pg-db-0', size: '4Gi', storageClass: 'ceph', phase: 'Pending' },
    ])
  })

  it('events: only those of the release\'s objects, newest first, at most 8, Warning kept', async () => {
    m.manifest.mockResolvedValue({ ok: true, value: 'kind: Deployment\nmetadata:\n  name: web-front\n' })
    m.pods.mockResolvedValue({ items: [pod('pod-xyz', [{ ready: true }])] })
    m.pvcs.mockResolvedValue({ items: [pvc('data-1', INSTANCE)] })
    const own = Array.from({ length: 10 }, (_, i) => ev(`kuma-rs-${i}`, `2026-12-06T14:02:${String(10 + i).padStart(2, '0')}Z`))
    m.events.mockResolvedValue({ items: [
      ...own,
      ev('pod-xyz', '2026-12-06T14:03:00Z', { type: 'Warning', reason: 'BackOff' }),
      ev('data-1', '2026-12-06T14:02:59Z', { involvedObject: { kind: 'PersistentVolumeClaim', name: 'data-1' } }),
      ev('web-front', '2026-12-06T14:02:58Z', { lastTimestamp: undefined, eventTime: '2026-12-06T14:02:58.000000Z' }),
      ev('other-app', '2026-12-06T14:05:00Z'),
      ev('kuma-elsewhere', '2026-12-06T14:05:00Z', { involvedObject: { kind: 'Pod', name: 'kuma-x', namespace: 'other' } }),
    ] })
    const r = await readReleaseProgress(input, 'apps', 'kuma')
    expect(r.events).toHaveLength(PROGRESS_EVENTS)
    expect(PROGRESS_EVENTS).toBe(8)
    expect(r.events[0]).toEqual({ time: '2026-12-06T14:03:00.000Z', type: 'Warning', reason: 'BackOff', message: 'about pod-xyz' })
    expect(r.events.map(e => e.message)).toEqual([
      'about pod-xyz', 'about data-1', 'about web-front', 'about kuma-rs-9', 'about kuma-rs-8', 'about kuma-rs-7', 'about kuma-rs-6', 'about kuma-rs-5',
    ])
    expect(r.events.some(e => e.message.includes('other'))).toBe(false)
  })

  it('an object of the release is named <release> or <release>-...: web catches web-6f9c, not webhook-x', async () => {
    m.events.mockResolvedValue({ items: [
      ev('web-6f9c', '2026-12-06T14:00:03Z'),
      ev('web', '2026-12-06T14:00:02Z', { involvedObject: { kind: 'Service', name: 'web' } }),
      ev('webhook-x', '2026-12-06T14:00:04Z'),
      ev('webapp', '2026-12-06T14:00:05Z'),
    ] })
    const r = await readReleaseProgress(input, 'apps', 'web')
    expect(r.events.map(e => e.message)).toEqual(['about web-6f9c', 'about web'])
  })

  it('an event without a time sorts last; a long message is cut', async () => {
    m.events.mockResolvedValue({ items: [
      { involvedObject: { name: 'kuma-0' }, reason: 'Odd', message: 'x'.repeat(600) },
      ev('kuma-1', '2026-12-06T14:00:00Z'),
    ] })
    const r = await readReleaseProgress(input, 'apps', 'kuma')
    expect(r.events.map(e => e.time)).toEqual(['2026-12-06T14:00:00.000Z', null])
    expect(r.events[1].message).toHaveLength(501)
    expect(r.events[1].type).toBe('Normal')
  })

  it('a part the cluster refuses is served empty and named, the others still read', async () => {
    m.pods.mockResolvedValue({ items: [pod('kuma-a', [{ ready: true }], { phase: 'Running' })] })
    m.pvcs.mockResolvedValue({ items: [pvc('kuma', INSTANCE)] })
    m.events.mockRejectedValue(new Error('events is forbidden: User "pxc" cannot list resource "events"'))
    m.manifest.mockResolvedValue({ ok: false, errorCode: 'forbidden' })
    const r = await readReleaseProgress(input, 'apps', 'kuma')
    expect(r.unread).toEqual(['events', 'manifest'])
    expect(r.pods.map(p => p.name)).toEqual(['kuma-a'])
    expect(r.volumes.map(v => v.name)).toEqual(['kuma'])
    expect(r.events).toEqual([])
    expect(JSON.stringify(r)).not.toContain('forbidden')

    m.pods.mockRejectedValue(new Error('timeout'))
    m.pvcs.mockRejectedValue(new Error('timeout'))
    m.events.mockResolvedValue({ items: [ev('kuma-1', '2026-12-06T14:00:00Z')] })
    m.manifest.mockRejectedValue(new Error('boom'))
    const r2 = await readReleaseProgress(input, 'apps', 'kuma')
    expect(r2.unread).toEqual(['pods', 'volumes', 'manifest'])
    expect(r2.events).toHaveLength(1)
  })

  it('throws when no list at all can be read, or when the credentials are unusable', async () => {
    m.pods.mockRejectedValue(new Error('connect ECONNREFUSED'))
    m.pvcs.mockRejectedValue(new Error('connect ECONNREFUSED'))
    m.events.mockRejectedValue(new Error('connect ECONNREFUSED'))
    await expect(readReleaseProgress(input, 'apps', 'kuma')).rejects.toThrow('cluster unreachable')
    m.built.ok = false
    await expect(readReleaseProgress(input, 'apps', 'kuma')).rejects.toThrow('cluster credentials unusable')
  })
})
