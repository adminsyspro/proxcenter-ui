import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  readDeploy: vi.fn(), listNs: vi.fn(), listDeploys: vi.fn(), readSecret: vi.fn(), createSecret: vi.fn(), replaceSecret: vi.fn(), readNs: vi.fn(), createNs: vi.fn(),
  list: vi.fn(), get: vi.fn(), create: vi.fn(), replace: vi.fn(), del: vi.fn(),
}))
vi.mock('../server/client', () => ({
  buildKubeClient: () => ({
    ok: true,
    makeApiClient: () => ({
      readNamespacedDeployment: (...a: unknown[]) => m.readDeploy(...a), listDeploymentForAllNamespaces: (...a: unknown[]) => m.listDeploys(...a),
      readNamespacedSecret: (...a: unknown[]) => m.readSecret(...a), createNamespacedSecret: (...a: unknown[]) => m.createSecret(...a),
      replaceNamespacedSecret: (...a: unknown[]) => m.replaceSecret(...a),
      readNamespace: (...a: unknown[]) => m.readNs(...a), createNamespace: (...a: unknown[]) => m.createNs(...a), listNamespace: (...a: unknown[]) => m.listNs(...a),
      listNamespacedCustomObject: (...a: unknown[]) => m.list(...a), getNamespacedCustomObject: (...a: unknown[]) => m.get(...a),
      createNamespacedCustomObject: (...a: unknown[]) => m.create(...a), replaceNamespacedCustomObject: (...a: unknown[]) => m.replace(...a),
      deleteNamespacedCustomObject: (...a: unknown[]) => m.del(...a),
    }),
  }),
}))

const projectOf = vi.hoisted(() => vi.fn())
vi.mock('@/lib/k8s/projects/repository', () => ({ projectOfNamespace: (...a: unknown[]) => projectOf(...a) }))

import {
  createBackup, createRestore, deleteSchedule, detectVelero, getBackup, listBackups, listNamespaceNames, listRestores, listSchedules, requestBackupDeletion, upsertSchedule, writeVeleroSecret,
} from './ops'

const input = { clusterId: 'c1', credentialVersion: 1 } as any
const notFound = Object.assign(new Error('not found'), { code: 404, body: { reason: 'NotFound' } })
const managed = { metadata: { labels: { 'app.kubernetes.io/managed-by': 'proxcenter' }, resourceVersion: '7' } }
const deployment = { spec: { template: { spec: { containers: [{ name: 'velero', image: 'docker.io/velero/velero:v1.18.2' }] } } }, status: { readyReplicas: 1 } }

beforeEach(() => {
  projectOf.mockReset().mockResolvedValue(null)
  for (const f of Object.values(m)) f.mockReset()
  for (const f of [m.createSecret, m.replaceSecret, m.createNs, m.create, m.replace, m.del]) f.mockResolvedValue({})
  m.listDeploys.mockResolvedValue({ items: [] })
})

describe('detectVelero', () => {
  it('finds no Velero when its deployment is not there', async () => {
    m.readDeploy.mockRejectedValue(notFound)
    expect((await detectVelero(input)).value).toEqual({ present: 'absent', ready: false, version: null, location: null })
  })

  it('tells ProxCenter\'s Velero, with its version, readiness and storage state, from one installed elsewhere', async () => {
    m.readDeploy.mockResolvedValue(deployment)
    m.readSecret.mockResolvedValue(managed)
    m.get.mockResolvedValue({ status: { phase: 'Unavailable', message: 'AccessDenied' } })
    expect((await detectVelero(input)).value).toEqual({ present: 'proxcenter', ready: true, version: 'v1.18.2', location: { phase: 'Unavailable', message: 'AccessDenied' } })
    expect(m.get.mock.calls[0][0]).toMatchObject({ group: 'velero.io', version: 'v1', namespace: 'velero', plural: 'backupstoragelocations', name: 'default' })
    m.readSecret.mockRejectedValue(notFound)
    expect((await detectVelero(input)).value!.present).toBe('foreign')
  })
})

describe('writeVeleroSecret', () => {
  it('writes nothing into a namespace a project holds: its members would read the S3 keys', async () => {
    projectOf.mockResolvedValue({ id: 'p1', name: 'team-a' })
    m.readNs.mockResolvedValue({})
    m.readSecret.mockRejectedValue(notFound)
    expect(await writeVeleroSecret(input, 'FILE')).toEqual({ ok: false, conflict: true })
    expect(projectOf).toHaveBeenCalledWith('c1', 'velero')
    expect(m.createSecret).not.toHaveBeenCalled()
    expect(m.replaceSecret).not.toHaveBeenCalled()
    expect(m.createNs).not.toHaveBeenCalled()
  })

  it('creates the namespace, privileged for the node agent, then the Secret labelled as ProxCenter\'s', async () => {
    m.readNs.mockRejectedValue(notFound)
    m.readSecret.mockRejectedValue(notFound)
    expect(await writeVeleroSecret(input, 'FILE')).toEqual({ ok: true, value: { created: true } })
    expect(m.createNs.mock.calls[0][0].body.metadata).toEqual({ name: 'velero', labels: { 'pod-security.kubernetes.io/enforce': 'privileged', 'app.kubernetes.io/managed-by': 'proxcenter' } })
    expect(m.createSecret.mock.calls[0][0]).toMatchObject({ namespace: 'velero', body: { metadata: { name: 'pxc-velero-s3', labels: { 'app.kubernetes.io/managed-by': 'proxcenter' } }, stringData: { cloud: 'FILE' } } })
  })

  it('replaces its own Secret, and never one it did not write', async () => {
    m.readNs.mockResolvedValue({})
    m.readSecret.mockResolvedValue(managed)
    expect((await writeVeleroSecret(input, 'FILE')).value).toEqual({ created: false })
    expect(m.replaceSecret.mock.calls[0][0].body.metadata.resourceVersion).toBe('7')
    m.readSecret.mockResolvedValue({ metadata: { labels: {} } })
    expect(await writeVeleroSecret(input, 'FILE')).toEqual({ ok: false, conflict: true })
  })
})

describe('backups', () => {
  it('lists them newest first with their state, namespaces and schedule', async () => {
    m.list.mockResolvedValue({ items: [
      { metadata: { name: 'pxc-1', labels: {} }, spec: { includedNamespaces: ['shop'] }, status: { phase: 'Completed', startTimestamp: '2026-12-11T08:00:00Z', completionTimestamp: '2026-12-11T08:01:00Z', expiration: '2027-01-10T08:00:00Z', progress: { itemsBackedUp: 12, totalItems: 12 } } },
      { metadata: { name: 'pxc-daily-2', labels: { 'velero.io/schedule-name': 'pxc-daily' } }, spec: { includedNamespaces: ['shop', 'db'] }, status: { phase: 'PartiallyFailed', startTimestamp: '2026-12-11T09:00:00Z', errors: 2, warnings: 1 } },
    ] })
    const r = await listBackups(input)
    expect(r.value!.map(b => [b.name, b.phase, b.schedule, b.errors])).toEqual([['pxc-daily-2', 'PartiallyFailed', 'pxc-daily', 2], ['pxc-1', 'Completed', null, 0]])
    expect(r.value![1]).toMatchObject({ namespaces: ['shop'], itemsDone: 12, itemsTotal: 12, expiresAt: '2027-01-10T08:00:00Z' })
  })

  it('takes one of the namespaces asked, volumes by file, on the default location', async () => {
    await createBackup(input, { name: 'pxc-20261211t0900', namespaces: ['shop'], ttlHours: 720 })
    expect(m.create.mock.calls[0][0]).toMatchObject({
      group: 'velero.io', version: 'v1', namespace: 'velero', plural: 'backups',
      body: { apiVersion: 'velero.io/v1', kind: 'Backup', metadata: { name: 'pxc-20261211t0900', labels: { 'app.kubernetes.io/managed-by': 'proxcenter' } }, spec: { includedNamespaces: ['shop'], ttl: '720h0m0s', defaultVolumesToFsBackup: true, storageLocation: 'default' } },
    })
  })

  it('is deleted, data included, through a DeleteBackupRequest, never by deleting its record', async () => {
    await requestBackupDeletion(input, 'pxc-1')
    expect(m.create.mock.calls[0][0]).toMatchObject({ plural: 'deletebackuprequests', body: { kind: 'DeleteBackupRequest', spec: { backupName: 'pxc-1' } } })
    expect(m.del).not.toHaveBeenCalled()
  })
})

describe('schedules', () => {
  it('creates one, or replaces it keeping its version, and deletes it', async () => {
    m.get.mockRejectedValue(notFound)
    await upsertSchedule(input, { name: 'pxc-daily', cron: '0 0 * * *', namespaces: ['shop'], ttlHours: 720, paused: false })
    expect(m.create.mock.calls[0][0].body).toMatchObject({ kind: 'Schedule', spec: { schedule: '0 0 * * *', paused: false, template: { includedNamespaces: ['shop'], ttl: '720h0m0s', defaultVolumesToFsBackup: true, storageLocation: 'default' } } })
    m.get.mockResolvedValue({ metadata: { resourceVersion: '9' } })
    await upsertSchedule(input, { name: 'pxc-daily', cron: '0 */6 * * *', namespaces: ['shop'], ttlHours: 24, paused: true })
    expect(m.replace.mock.calls[0][0].body).toMatchObject({ metadata: { name: 'pxc-daily', resourceVersion: '9' }, spec: { schedule: '0 */6 * * *', paused: true } })
    await deleteSchedule(input, 'pxc-daily')
    expect(m.del.mock.calls[0][0]).toMatchObject({ plural: 'schedules', name: 'pxc-daily' })
  })

  it('lists them with their last backup', async () => {
    m.list.mockResolvedValue({ items: [{ metadata: { name: 'pxc-daily' }, spec: { schedule: '0 0 * * *', paused: true, template: { includedNamespaces: ['shop'], ttl: '720h0m0s' } }, status: { lastBackup: '2026-12-11T00:00:00Z' } }] })
    expect((await listSchedules(input)).value).toEqual([{ name: 'pxc-daily', cron: '0 0 * * *', namespaces: ['shop'], ttlHours: 720, paused: true, lastBackup: '2026-12-11T00:00:00Z' }])
  })
})

describe('restores', () => {
  it('restores the namespaces asked, under new names when mapped, volumes included', async () => {
    await createRestore(input, { name: 'pxc-restore-1', backup: 'pxc-1', namespaces: ['shop'], mapping: { shop: 'shop-restore' } })
    expect(m.create.mock.calls[0][0].body).toMatchObject({ kind: 'Restore', spec: { backupName: 'pxc-1', includedNamespaces: ['shop'], namespaceMapping: { shop: 'shop-restore' }, restorePVs: true } })
  })

  it('lists them newest first', async () => {
    m.list.mockResolvedValue({ items: [
      { metadata: { name: 'r1' }, spec: { backupName: 'pxc-1', namespaceMapping: {} }, status: { phase: 'Completed', startTimestamp: '2026-12-11T08:00:00Z' } },
      { metadata: { name: 'r2' }, spec: { backupName: 'pxc-1', namespaceMapping: { shop: 'shop-restore' } }, status: { phase: 'InProgress', startTimestamp: '2026-12-11T09:00:00Z', errors: 0 } },
    ] })
    expect((await listRestores(input)).value!.map(r => [r.name, r.phase, r.mapping])).toEqual([['r2', 'InProgress', { shop: 'shop-restore' }], ['r1', 'Completed', {}]])
  })
})

describe('listNamespaceNames', () => {
  it('names the namespaces a backup can take, sorted, without Velero\'s own', async () => {
    m.listNs.mockResolvedValue({ items: [{ metadata: { name: 'shop' } }, { metadata: { name: 'velero' } }, { metadata: { name: 'db' } }, { metadata: {} }] })
    expect((await listNamespaceNames(input)).value).toEqual(['db', 'shop'])
  })
})

describe('review fixes', () => {
  it('takes a Velero deployed in another namespace or under another name for one installed elsewhere', async () => {
    m.readDeploy.mockRejectedValue(notFound)
    m.listDeploys.mockResolvedValue({ items: [{ metadata: { name: 'backup-velero', namespace: 'velero-system' } }] })
    expect((await detectVelero(input)).value).toMatchObject({ present: 'foreign' })
    expect(m.listDeploys.mock.calls[0][0]).toMatchObject({ labelSelector: 'app.kubernetes.io/name=velero' })
  })

  it('gives no version for an image pinned by digest', async () => {
    m.readDeploy.mockResolvedValue({ spec: { template: { spec: { containers: [{ name: 'velero', image: 'velero/velero@sha256:abc' }] } } }, status: {} })
    m.readSecret.mockResolvedValue(managed)
    m.get.mockRejectedValue(notFound)
    expect((await detectVelero(input)).value!.version).toBeNull()
  })

  it('reads every page of backups, not only the first 500', async () => {
    m.list.mockResolvedValueOnce({ items: [{ metadata: { name: 'a' }, status: {} }], metadata: { continue: 'next' } })
      .mockResolvedValueOnce({ items: [{ metadata: { name: 'b' }, status: {} }], metadata: {} })
    expect((await listBackups(input)).value!.map(b => b.name).sort()).toEqual(['a', 'b'])
    expect(m.list.mock.calls[1][0]).toMatchObject({ _continue: 'next' })
  })

  it('reads one backup by its name, null when it is gone', async () => {
    m.get.mockResolvedValue({ metadata: { name: 'pxc-1' }, spec: { includedNamespaces: ['shop'] }, status: { phase: 'Completed' } })
    expect((await getBackup(input, 'pxc-1')).value).toMatchObject({ name: 'pxc-1', phase: 'Completed', namespaces: ['shop'] })
    expect(m.get.mock.calls[0][0]).toMatchObject({ plural: 'backups', name: 'pxc-1' })
    m.get.mockRejectedValue(notFound)
    expect(await getBackup(input, 'gone')).toEqual({ ok: true, value: null })
  })

  it('keeps a schedule\'s status when it is changed, so its last backup is not forgotten', async () => {
    m.get.mockResolvedValue({ metadata: { resourceVersion: '9' }, status: { phase: 'Enabled', lastBackup: '2026-12-11T00:00:00Z' } })
    await upsertSchedule(input, { name: 'pxc-daily', cron: '0 0 * * *', namespaces: ['shop'], ttlHours: 24, paused: true })
    expect(m.replace.mock.calls[0][0].body.status).toEqual({ phase: 'Enabled', lastBackup: '2026-12-11T00:00:00Z' })
  })
})
