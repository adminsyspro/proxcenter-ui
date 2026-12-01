import { beforeEach, describe, expect, it, vi } from 'vitest'

const apps = { listDeploymentForAllNamespaces: vi.fn(), listStatefulSetForAllNamespaces: vi.fn(), listDaemonSetForAllNamespaces: vi.fn() }
const batch = { listCronJobForAllNamespaces: vi.fn(), listJobForAllNamespaces: vi.fn() }
const core = { listServiceForAllNamespaces: vi.fn() }
let buildOk = true
vi.mock('./client', () => ({
  buildKubeClient: () => (buildOk
    // The client's classes are named ObjectAppsV1Api and so on once bundled.
    ? { ok: true, makeApiClient: (cls: { name: string }) => (cls.name.includes('AppsV1') ? apps : cls.name.includes('BatchV1') ? batch : core) }
    : { ok: false, error: 'bad' }),
}))

import { APPLICATIONS_LIST_CAP, JOB_PAGES, listApplications } from './applications'

const input = { clusterId: 'c1', credentialVersion: 1, server: 'https://x', cred: { type: 'token' as const, value: 't' } }
const empty = { items: [], metadata: {} }

beforeEach(() => {
  buildOk = true
  for (const f of [...Object.values(apps), ...Object.values(batch), ...Object.values(core)]) f.mockReset().mockResolvedValue(empty)
})

describe('listApplications', () => {
  it('reads the six lists, capped, and builds the applications', async () => {
    apps.listDeploymentForAllNamespaces.mockResolvedValue({ items: [{ metadata: { name: 'web', namespace: 'shop', labels: { app: 'web' } }, spec: { replicas: 1 }, status: { readyReplicas: 1 } }], metadata: {} })
    const r = await listApplications(input)
    expect(r.ok).toBe(true)
    expect(r.value?.applications.map(a => a.name)).toEqual(['web'])
    expect(r.value?.truncated).toEqual([])
    for (const f of [...Object.values(apps), ...Object.values(batch), ...Object.values(core)]) expect(f).toHaveBeenCalledWith({ limit: APPLICATIONS_LIST_CAP })
    expect(JOB_PAGES).toBe(4)
    expect(APPLICATIONS_LIST_CAP).toBe(500)
  })

  it('says which lists stopped at the cap', async () => {
    batch.listJobForAllNamespaces.mockResolvedValue({ items: [], metadata: { _continue: 'x' } })
    core.listServiceForAllNamespaces.mockResolvedValue({ items: [], metadata: { _continue: 'y' } })
    expect((await listApplications(input)).value?.truncated).toEqual(['job', 'service'])
    expect(batch.listJobForAllNamespaces).toHaveBeenCalledTimes(JOB_PAGES)
  })

  it('reads the Jobs over a few pages, the runs of CronJobs filling the first ones', async () => {
    const run = (n: number) => ({ metadata: { name: `run-${n}`, namespace: 'shop', ownerReferences: [{ kind: 'CronJob', name: 'c' }] }, spec: {}, status: {} })
    const own = { metadata: { name: 'migrate', namespace: 'shop', labels: { app: 'migrate' } }, spec: {}, status: { succeeded: 1 } }
    batch.listJobForAllNamespaces
      .mockResolvedValueOnce({ items: [run(1), run(2)], metadata: { _continue: 'p2' } })
      .mockResolvedValueOnce({ items: [own], metadata: {} })
    const r = await listApplications(input)
    expect(batch.listJobForAllNamespaces).toHaveBeenNthCalledWith(2, { limit: APPLICATIONS_LIST_CAP, _continue: 'p2' })
    expect(r.value?.applications.map(a => a.name)).toEqual(['migrate'])
    expect(r.value?.truncated).toEqual([])
  })

  it('fails as a whole when one list cannot be read, with the cluster answer', async () => {
    core.listServiceForAllNamespaces.mockRejectedValue({ code: 403, body: { reason: 'Forbidden' } })
    expect(await listApplications(input)).toEqual({ ok: false, errorCode: 'forbidden' })
  })

  it('says the configuration is unusable when no client can be built', async () => {
    buildOk = false
    expect(await listApplications(input)).toEqual({ ok: false, errorCode: 'config' })
  })
})
