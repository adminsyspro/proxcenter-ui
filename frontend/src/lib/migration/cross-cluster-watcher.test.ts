import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const {
  applyRestorePlanMock,
  rollbackPrereqsOnSourceMock,
  pveFetchMock,
  decryptSecretMock,
  getTenantPrismaMock,
  getNodeIpMock,
  executeSSHDirectMock,
  shellEscapeMock,
  safeLogMock,
  orchestratorHeadersMock,
  decideMock,
  leftoversMock,
} = vi.hoisted(() => ({
  applyRestorePlanMock: vi.fn(),
  rollbackPrereqsOnSourceMock: vi.fn(),
  pveFetchMock: vi.fn(),
  decryptSecretMock: vi.fn(),
  getTenantPrismaMock: vi.fn(),
  getNodeIpMock: vi.fn(),
  executeSSHDirectMock: vi.fn(),
  shellEscapeMock: vi.fn(),
  safeLogMock: vi.fn(),
  orchestratorHeadersMock: vi.fn(),
  decideMock: vi.fn(),
  leftoversMock: vi.fn(),
}))

vi.mock('@/lib/migration/sourceLeftovers', () => ({
  cleanSourceLeftovers: (...args: any[]) => leftoversMock(...args),
}))

vi.mock('@/lib/proxmox/unreferencedDisks', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/proxmox/unreferencedDisks')>()),
  decideUnreferencedDiskPurge: (...args: any[]) => decideMock(...args),
}))

vi.mock('@/lib/migration/ccm-prereqs', () => ({
  applyRestorePlan: (...args: any[]) => applyRestorePlanMock(...args),
  rollbackPrereqsOnSource: (...args: any[]) => rollbackPrereqsOnSourceMock(...args),
}))

vi.mock('@/lib/proxmox/client', () => ({
  pveFetch: (...args: any[]) => pveFetchMock(...args),
}))

vi.mock('@/lib/crypto/secret', () => ({
  decryptSecret: (...args: any[]) => decryptSecretMock(...args),
}))

vi.mock('@/lib/tenant', () => ({
  getTenantPrisma: (...args: any[]) => getTenantPrismaMock(...args),
}))

vi.mock('@/lib/ssh/node-ip', () => ({
  getNodeIp: (...args: any[]) => getNodeIpMock(...args),
}))

// The real executeSSHWithCredentials (barrier, orchestrator, ssh2): only ssh2 is stubbed.
vi.mock('@/lib/ssh/exec', async importActual => ({
  ...(await importActual<typeof import('@/lib/ssh/exec')>()),
  executeSSHDirect: (...args: any[]) => executeSSHDirectMock(...args),
  shellEscape: (...args: any[]) => shellEscapeMock(...args),
}))

vi.mock('@/lib/log/sanitize', () => ({
  safeLog: (...args: any[]) => safeLogMock(...args),
}))

// The address comes from the shared resolver, whatever the environment of the run.
vi.mock('@/lib/orchestrator/url', () => ({
  ORCHESTRATOR_URL: 'http://orchestrator.test:8080',
  orchestratorUrl: () => 'http://orchestrator.test:8080',
  hasOrchestrator: () => true,
}))
vi.mock('@/lib/orchestrator/headers', () => ({
  orchestratorHeaders: (...args: any[]) => orchestratorHeadersMock(...args),
}))

import { watchMigrationAndCleanup } from './cross-cluster-watcher'

const SOURCE_CONN = { id: 'source-connection', name: 'Source' } as any
const TARGET_CONN = { id: 'target-connection', name: 'Target' } as any
const CAPTURE = { ha: { sid: 'vm:100' }, replicationJobs: [] } as any

const BASE_OPTS = {
  connectionId: 'source-connection',
  tenantId: 'tenant-1',
  sourceConn: SOURCE_CONN,
  sourceNode: 'source-node',
  vmid: '100',
  upid: 'UPID:source-node:123',
  deleteSource: false,
}

const deleteCalls = () => pveFetchMock.mock.calls.filter((call) => call[2]?.method === 'DELETE')

beforeEach(() => {
  applyRestorePlanMock.mockReset().mockResolvedValue({ restored: [], errors: [] })
  rollbackPrereqsOnSourceMock.mockReset().mockResolvedValue({ restored: [], errors: [] })
  pveFetchMock.mockReset()
  decryptSecretMock.mockReset()
  getTenantPrismaMock.mockReset()
  getNodeIpMock.mockReset().mockResolvedValue('10.0.0.10')
  executeSSHDirectMock.mockReset().mockResolvedValue({ success: true })
  shellEscapeMock.mockReset().mockImplementation((value: string) => `'${value}'`)
  safeLogMock.mockReset().mockImplementation((value: unknown) => String(value))
  orchestratorHeadersMock.mockReset().mockReturnValue({ 'Content-Type': 'application/json' })
  decideMock.mockReset().mockResolvedValue({ destroyUnreferenced: true, keptVolumes: [] })
  leftoversMock.mockReset().mockResolvedValue({ cleaned: ['pool', 'acl', 'firewall', 'backup jobs'], left: [] })

  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('watchMigrationAndCleanup', () => {
  it('returns before polling when vmid is invalid', async () => {
    await watchMigrationAndCleanup({ ...BASE_OPTS, vmid: '9; rm -rf /' })

    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('rolls prerequisites back after the status poll times out', async () => {
    vi.useFakeTimers()
    pveFetchMock.mockResolvedValue({ status: 'running' })

    const watcher = watchMigrationAndCleanup({
      ...BASE_OPTS,
      restore: { capture: CAPTURE } as any,
    })
    await vi.advanceTimersByTimeAsync(21_600_000)
    await watcher

    // Kept polling instead of giving up on the first non-final status, without
    // pinning the exact poll budget: that number is a tuning knob, not a contract.
    expect(pveFetchMock.mock.calls.length).toBeGreaterThan(100)
    expect(rollbackPrereqsOnSourceMock).toHaveBeenCalledOnce()
    expect(rollbackPrereqsOnSourceMock).toHaveBeenCalledWith(SOURCE_CONN, CAPTURE, { vmid: '100', type: 'qemu' })
  })

  it('rolls prerequisites back and does not restore the target after a failed migration', async () => {
    pveFetchMock.mockResolvedValueOnce({ status: 'stopped', exitstatus: 'command failed' })

    await watchMigrationAndCleanup({
      ...BASE_OPTS,
      targetConn: TARGET_CONN,
      restore: { capture: CAPTURE, restoreHa: true } as any,
    })

    expect(rollbackPrereqsOnSourceMock).toHaveBeenCalledOnce()
    expect(rollbackPrereqsOnSourceMock).toHaveBeenCalledWith(SOURCE_CONN, CAPTURE, { vmid: '100', type: 'qemu' })
    expect(applyRestorePlanMock).not.toHaveBeenCalled()
  })

  it('does not roll prerequisites back when rollbackOnFailure is false', async () => {
    pveFetchMock.mockResolvedValueOnce({ status: 'stopped', exitstatus: 'command failed' })

    await watchMigrationAndCleanup({
      ...BASE_OPTS,
      restore: { capture: CAPTURE, rollbackOnFailure: false } as any,
    })

    expect(rollbackPrereqsOnSourceMock).not.toHaveBeenCalled()
  })

  it('treats migration problems as success when the task log says migration completed', async () => {
    const restore = { capture: CAPTURE, restoreHa: true } as any
    pveFetchMock
      .mockResolvedValueOnce({ status: 'stopped', exitstatus: 'migration problems' })
      .mockResolvedValueOnce([{ t: 'migration status: completed' }])
      .mockResolvedValueOnce({})

    await watchMigrationAndCleanup({ ...BASE_OPTS, targetConn: TARGET_CONN, restore })

    expect(applyRestorePlanMock).toHaveBeenCalledWith(TARGET_CONN, restore, {
      vmid: '100',
      type: 'qemu',
      node: undefined,
    })
    expect(rollbackPrereqsOnSourceMock).not.toHaveBeenCalled()
  })

  it('restores the target using targetVmid when set and source vmid otherwise', async () => {
    const restore = { capture: CAPTURE, restoreHa: true } as any
    pveFetchMock
      .mockResolvedValueOnce({ status: 'stopped', exitstatus: 'OK' })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({ status: 'stopped', exitstatus: 'OK' })
      .mockResolvedValueOnce({})

    await watchMigrationAndCleanup({
      ...BASE_OPTS,
      targetConn: TARGET_CONN,
      targetNode: 'target-node',
      targetVmid: '200',
      guestType: 'lxc',
      restore,
    })
    await watchMigrationAndCleanup({
      ...BASE_OPTS,
      targetConn: TARGET_CONN,
      targetNode: 'target-node',
      restore,
    })

    expect(applyRestorePlanMock).toHaveBeenNthCalledWith(1, TARGET_CONN, restore, {
      vmid: '200',
      type: 'lxc',
      node: 'target-node',
    })
    expect(applyRestorePlanMock).toHaveBeenNthCalledWith(2, TARGET_CONN, restore, {
      vmid: '100',
      type: 'qemu',
      node: 'target-node',
    })
  })

  it('stops before source deletion when restoring the target reports errors', async () => {
    const restore = { capture: CAPTURE, restoreHa: true } as any
    pveFetchMock
      .mockResolvedValueOnce({ status: 'stopped', exitstatus: 'OK' })
      .mockResolvedValueOnce({})
    applyRestorePlanMock.mockResolvedValueOnce({ restored: [], errors: ['boom'] })

    await watchMigrationAndCleanup({
      ...BASE_OPTS,
      deleteSource: true,
      targetConn: TARGET_CONN,
      restore,
    })

    expect(applyRestorePlanMock).toHaveBeenCalledOnce()
    expect(deleteCalls()).toHaveLength(0)
  })

  // #1335: remote_migrate with delete=1 removes the source itself; PVE then
  // answers its config with a 500, not a 404.
  it('treats the 500 "Configuration file does not exist" as a source already gone', async () => {
    pveFetchMock
      .mockResolvedValueOnce({ status: 'stopped', exitstatus: 'OK' })
      .mockRejectedValueOnce(new Error("PVE 500 /nodes/source-node/qemu/100/config: {\"data\":null,\"message\":\"Configuration file 'nodes/source-node/qemu-server/100.conf' does not exist\\n\"}"))

    const outcome = await watchMigrationAndCleanup({ ...BASE_OPTS, deleteSource: true })

    expect(outcome).toEqual({ outcome: 'completed', sourceLeft: false })
    expect(executeSSHDirectMock).not.toHaveBeenCalled()
    expect(deleteCalls()).toHaveLength(0)
  })

  it('does not unlock or delete when the source VM is already gone', async () => {
    pveFetchMock
      .mockResolvedValueOnce({ status: 'stopped', exitstatus: 'OK' })
      .mockRejectedValueOnce(new Error('HTTP 404: VM does not exist'))

    await watchMigrationAndCleanup({ ...BASE_OPTS, deleteSource: true })

    expect(getNodeIpMock).not.toHaveBeenCalled()
    expect(executeSSHDirectMock).not.toHaveBeenCalled()
    expect(deleteCalls()).toHaveLength(0)
  })

  it('unlocks a locked VM over SSH before deleting the source', async () => {
    pveFetchMock
      .mockResolvedValueOnce({ status: 'stopped', exitstatus: 'OK' })
      .mockResolvedValueOnce({ lock: 'migrate' })
      .mockResolvedValueOnce(undefined)
    getTenantPrismaMock.mockReturnValue({
      connection: {
        findUnique: vi.fn().mockResolvedValue({
          sshEnabled: true,
          sshPort: 22,
          sshUser: 'root',
          sshAuthMethod: 'password',
          sshPassEnc: 'encrypted-password',
          sshUseSudo: false,
        }),
      },
    })
    decryptSecretMock.mockReturnValue('password')
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue({ success: true, output: 'unlocked' }),
    })
    vi.stubGlobal('fetch', fetchMock)

    await watchMigrationAndCleanup({ ...BASE_OPTS, deleteSource: true })

    expect(fetchMock).toHaveBeenCalledWith(
      'http://orchestrator.test:8080/api/v1/ssh/exec',
      expect.objectContaining({
        method: 'POST',
        body: expect.stringContaining('qm unlock 100'),
      }),
    )
    expect(deleteCalls()).toEqual([
      [
        SOURCE_CONN,
        '/nodes/source-node/qemu/100?purge=1&destroy-unreferenced-disks=1',
        { method: 'DELETE' },
      ],
    ])
  })

  it('unlocks a container with pct and deletes it under its own path', async () => {
    pveFetchMock
      .mockResolvedValueOnce({ status: 'stopped', exitstatus: 'OK' })
      .mockResolvedValueOnce({ lock: 'migrate' })
      .mockResolvedValueOnce(undefined)
    getTenantPrismaMock.mockReturnValue({
      connection: {
        findUnique: vi.fn().mockResolvedValue({ sshEnabled: true, sshPort: 22, sshUser: 'root', sshAuthMethod: 'password', sshPassEnc: 'enc', sshUseSudo: false }),
      },
    })
    decryptSecretMock.mockReturnValue('password')
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: vi.fn().mockResolvedValue({ success: true }) })
    vi.stubGlobal('fetch', fetchMock)

    const outcome = await watchMigrationAndCleanup({ ...BASE_OPTS, deleteSource: true, guestType: 'lxc' })

    expect(outcome).toEqual({ outcome: 'completed', sourceLeft: false })
    expect(pveFetchMock).toHaveBeenCalledWith(SOURCE_CONN, '/nodes/source-node/lxc/100/config')
    expect(fetchMock).toHaveBeenCalledWith(
      'http://orchestrator.test:8080/api/v1/ssh/exec',
      expect.objectContaining({ body: expect.stringContaining('pct unlock 100') }),
    )
    expect(decideMock).toHaveBeenCalledWith(expect.objectContaining({ type: 'lxc' }))
    expect(deleteCalls()).toEqual([[SOURCE_CONN, '/nodes/source-node/lxc/100?purge=1&destroy-unreferenced-disks=1', { method: 'DELETE' }]])
  })

  // Lab 09/12: with the task viewer open, the task route unlocks the source at
  // the same time; one of the two pct unlock fails, the guest is unlocked.
  it('goes on with the deletion when its unlock failed but the lock is gone anyway', async () => {
    pveFetchMock
      .mockResolvedValueOnce({ status: 'stopped', exitstatus: 'OK' })
      .mockResolvedValueOnce({ lock: 'migrate' })
      .mockResolvedValueOnce({ hostname: 'ct' })
      .mockResolvedValueOnce(undefined)
    getTenantPrismaMock.mockReturnValue({
      connection: { findUnique: vi.fn().mockResolvedValue({ sshEnabled: true, sshPort: 22, sshUser: 'root', sshAuthMethod: 'password', sshPassEnc: 'enc', sshUseSudo: false }) },
    })
    decryptSecretMock.mockReturnValue('password')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: vi.fn().mockResolvedValue({ success: false, error: 'command failed: Process exited with status 255' }) }))

    const outcome = await watchMigrationAndCleanup({ ...BASE_OPTS, deleteSource: true, guestType: 'lxc' })

    expect(outcome).toEqual({ outcome: 'completed', sourceLeft: false })
    expect(deleteCalls()).toEqual([[SOURCE_CONN, '/nodes/source-node/lxc/100?purge=1&destroy-unreferenced-disks=1', { method: 'DELETE' }]])
  })

  it('still keeps the source when its unlock failed and the lock is still there', async () => {
    pveFetchMock
      .mockResolvedValueOnce({ status: 'stopped', exitstatus: 'OK' })
      .mockResolvedValueOnce({ lock: 'migrate' })
      .mockResolvedValueOnce({ lock: 'migrate' })
    getTenantPrismaMock.mockReturnValue({
      connection: { findUnique: vi.fn().mockResolvedValue({ sshEnabled: true, sshPort: 22, sshUser: 'root', sshAuthMethod: 'password', sshPassEnc: 'enc', sshUseSudo: false }) },
    })
    decryptSecretMock.mockReturnValue('password')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: vi.fn().mockResolvedValue({ success: false, error: 'denied' }) }))

    const outcome = await watchMigrationAndCleanup({ ...BASE_OPTS, deleteSource: true })

    expect(outcome).toEqual({ outcome: 'completed', sourceLeft: true })
    expect(deleteCalls()).toHaveLength(0)
  })

  it('removes the leftovers of a source the migration task deleted itself, without SSH', async () => {
    pveFetchMock
      .mockResolvedValueOnce({ status: 'stopped', exitstatus: 'OK' })
      .mockRejectedValueOnce(new Error("PVE 500 /nodes/source-node/lxc/100/config: Configuration file 'nodes/source-node/lxc/100.conf' does not exist"))
    leftoversMock.mockResolvedValueOnce({ cleaned: ['pool', 'acl', 'firewall'], left: ['backup job daily: PVE 403 Sys.Modify'] })

    const outcome = await watchMigrationAndCleanup({ ...BASE_OPTS, deleteSource: true, guestType: 'lxc', nativeDelete: true, sourcePool: 'tenant-a' })

    expect(outcome).toEqual({ outcome: 'completed', sourceLeft: false })
    expect(leftoversMock).toHaveBeenCalledWith(SOURCE_CONN, { node: 'source-node', type: 'lxc', vmid: '100', pool: 'tenant-a' })
    expect(getTenantPrismaMock).not.toHaveBeenCalled()
    expect(deleteCalls()).toHaveLength(0)
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('leftover kept: backup job daily'))
  })

  it('leaves the source configuration alone when the migration was not asked to delete it', async () => {
    pveFetchMock
      .mockResolvedValueOnce({ status: 'stopped', exitstatus: 'OK' })
      .mockRejectedValueOnce(new Error('HTTP 404: VM does not exist'))

    await watchMigrationAndCleanup({ ...BASE_OPTS, deleteSource: true })

    expect(leftoversMock).not.toHaveBeenCalled()
  })

  it('does not remove leftovers when the migration failed', async () => {
    pveFetchMock.mockResolvedValueOnce({ status: 'stopped', exitstatus: 'migration aborted' })

    const outcome = await watchMigrationAndCleanup({ ...BASE_OPTS, deleteSource: true, nativeDelete: true })

    expect(outcome).toEqual({ outcome: 'failed', exitstatus: 'migration aborted' })
    expect(leftoversMock).not.toHaveBeenCalled()
  })

  // ui#1460, measured on the lab: the target imported the disk as
  // vm-100-disk-1 on the storage both clusters reach, and the source delete
  // with destroy-unreferenced-disks wiped it.
  it('deletes the source without destroy-unreferenced-disks when the target may own a shared volume', async () => {
    pveFetchMock
      .mockResolvedValueOnce({ status: 'stopped', exitstatus: 'OK' })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce(undefined)
    decideMock.mockResolvedValueOnce({ destroyUnreferenced: false, keptVolumes: ['Shared:vm-100-disk-1'] })

    const outcome = await watchMigrationAndCleanup({ ...BASE_OPTS, deleteSource: true })

    expect(outcome).toEqual({ outcome: 'completed', sourceLeft: false })
    expect(decideMock).toHaveBeenCalledWith({ conn: SOURCE_CONN, connectionId: 'source-connection', node: 'source-node', type: 'qemu', vmid: '100' })
    expect(deleteCalls()).toEqual([[SOURCE_CONN, '/nodes/source-node/qemu/100?purge=1', { method: 'DELETE' }]])
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('Kept Shared:vm-100-disk-1'))
  })

  // roadmap#192: once the guest moved, a reload shows it on the target and no
  // longer on the source, instead of waiting out the inventory TTL.
  it('moves the guest across the cached inventories once the migration is done', async () => {
    const cache = await import('@/lib/cache/inventoryCache')
    cache.invalidateInventoryCache()
    const cluster = (id: string, vmids: number[]) => ({
      id, nodes: [{ node: 'n1', status: 'online', guests: vmids.map(vmid => ({ vmid, type: 'qemu', node: 'n1', status: 'running' })) }],
    })
    cache.setCachedInventory({
      clusters: [cluster('source-connection', [100]), cluster('target-connection', [])],
      pbsServers: [], externalHypervisors: [], storageResources: [], stats: {} as any,
    })
    pveFetchMock.mockImplementation(async (conn: any, path: string, init?: any) => {
      if (path.includes('/tasks/')) return { status: 'stopped', exitstatus: 'OK' }
      if (path === '/cluster/resources?type=vm') return conn === TARGET_CONN ? [{ vmid: 100, type: 'qemu', node: 'n1', status: 'running' }] : []
      if (init?.method === 'DELETE') return 'UPID:delete'
      return {}
    })

    await watchMigrationAndCleanup({ ...BASE_OPTS, deleteSource: true, targetConn: TARGET_CONN })

    const hit = cache.getInventoryFromCache()
    const vmidsOf = (id: string) => hit.status === 'miss' ? null
      : hit.data.clusters.find((c: any) => c.id === id).nodes[0].guests.map((g: any) => g.vmid)
    expect(vmidsOf('source-connection')).toEqual([])
    expect(vmidsOf('target-connection')).toEqual([100])
    expect(deleteCalls()).toHaveLength(1)
  })
})
