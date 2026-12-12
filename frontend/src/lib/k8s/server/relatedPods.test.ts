import { describe, expect, it, vi } from 'vitest'
import { RELATED_PODS_CAP, relatedPods } from './relatedPods'

const pod = (name: string, over: any = {}) => ({
  metadata: { name, namespace: 'shop', uid: `uid-${name}`, labels: { 'pod-template-hash': 'h1' }, ownerReferences: [{ kind: 'ReplicaSet', name: 'web-h1' }] },
  spec: { containers: [{ name: 'app' }, { name: 'side' }] },
  status: { phase: 'Running', containerStatuses: [{ name: 'app', ready: true, restartCount: 2 }, { name: 'side', ready: true, restartCount: 1 }] },
  ...over,
})

const OWNER = { kind: 'deployment' as const, name: 'web', namespace: 'shop' }

describe('relatedPods', () => {
  it('lists the pods the workload selects, with their state', async () => {
    const list = vi.fn(async () => ({
      items: [pod('web-1'), pod('web-2', { status: { phase: 'Running', containerStatuses: [{ name: 'app', ready: false, restartCount: 9, state: { waiting: { reason: 'CrashLoopBackOff' } } }] } })],
      metadata: {},
    }))
    const r = await relatedPods({ listNamespacedPod: list }, OWNER, { matchLabels: { app: 'web' } })
    expect(list).toHaveBeenCalledWith({ namespace: 'shop', labelSelector: 'app=web', limit: RELATED_PODS_CAP })
    expect(r).toEqual({
      pods: [
        { name: 'web-2', namespace: 'shop', uid: 'uid-web-2', phase: 'Running', ready: '0/2', restarts: 9, reason: 'CrashLoopBackOff' },
        { name: 'web-1', namespace: 'shop', uid: 'uid-web-1', phase: 'Running', ready: '2/2', restarts: 3 },
      ],
      truncated: false,
    })
    expect(RELATED_PODS_CAP).toBe(50)
  })

  it('says there were more, and reads nothing for an empty selector', async () => {
    const list = vi.fn(async () => ({ items: [pod('a')], metadata: { _continue: 'x' } }))
    expect((await relatedPods({ listNamespacedPod: list }, OWNER, { matchLabels: { app: 'a' } }))?.truncated).toBe(true)
    list.mockClear()
    expect(await relatedPods({ listNamespacedPod: list }, OWNER, {})).toBeNull()
    expect(list).not.toHaveBeenCalled()
  })

  it('gives nothing when the pods cannot be read, the drawer staying served', async () => {
    const list = vi.fn(async () => { throw Object.assign(new Error('forbidden'), { code: 403 }) })
    expect(await relatedPods({ listNamespacedPod: list }, OWNER, { matchLabels: { app: 'a' } })).toBeNull()
  })

  it('keeps only the pods the workload owns, not those the selector of another workload also matches', async () => {
    const foreign = pod('web-canary-1', { metadata: { name: 'web-canary-1', namespace: 'shop', labels: { 'pod-template-hash': 'h9' }, ownerReferences: [{ kind: 'ReplicaSet', name: 'web-canary-h9' }] } })
    const list = vi.fn(async () => ({ items: [pod('web-1'), foreign], metadata: {} }))
    expect((await relatedPods({ listNamespacedPod: list }, OWNER, { matchLabels: { app: 'web' } }))!.pods.map(p => p.name)).toEqual(['web-1'])
    const sts = pod('db-0', { metadata: { name: 'db-0', namespace: 'shop', ownerReferences: [{ kind: 'StatefulSet', name: 'db' }] } })
    const list2 = vi.fn(async () => ({ items: [sts], metadata: {} }))
    expect((await relatedPods({ listNamespacedPod: list2 }, { kind: 'statefulset', name: 'db', namespace: 'shop' }, { matchLabels: { app: 'db' } }))!.pods).toHaveLength(1)
  })

  it('counts a native sidecar in ready and init restarts in restarts', async () => {
    const withSidecar = pod('web-1', {
      spec: { initContainers: [{ name: 'proxy', restartPolicy: 'Always' }, { name: 'migrate' }], containers: [{ name: 'app' }] },
      status: { phase: 'Running', initContainerStatuses: [{ name: 'proxy', ready: true, restartCount: 2 }, { name: 'migrate', ready: false, restartCount: 1 }], containerStatuses: [{ name: 'app', ready: true, restartCount: 0 }] },
    })
    const list = vi.fn(async () => ({ items: [withSidecar], metadata: {} }))
    const [p] = (await relatedPods({ listNamespacedPod: list }, OWNER, { matchLabels: { app: 'web' } }))!.pods
    expect([p.ready, p.restarts]).toEqual(['2/2', 3])
  })
})
