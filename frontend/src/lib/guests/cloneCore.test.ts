/**
 * roadmap#285: the clone of the guest route, callable outside any request
 * (the VDI reconciler). No after(), no cookies: the caller hands its tenant,
 * names it around the call (runWithBackgroundTenant), and gives a defer() for
 * the work that waits on the PVE task.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  pveFetch: vi.fn<(...a: any[]) => Promise<any>>(),
  resolveVdcForTenant: vi.fn<(...a: any[]) => Promise<any>>(),
  checkAndReserveVdcQuota: vi.fn<(...a: any[]) => Promise<any>>(),
  release: vi.fn(),
  waitForTaskStopped: vi.fn<(...a: any[]) => Promise<any>>(),
  checkVmidAgainstTenantRange: vi.fn<(...a: any[]) => Promise<any>>(),
  getTenantInfrastructureScope: vi.fn<(...a: any[]) => Promise<any>>(),
}))

vi.mock('next/server', async (io) => ({
  ...(await io<typeof import('next/server')>()),
  after: () => { throw new Error('after() called outside a request') },
}))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: m.pveFetch }))
vi.mock('@/lib/vdc/quota', () => ({ resolveVdcForTenant: m.resolveVdcForTenant, checkAndReserveVdcQuota: m.checkAndReserveVdcQuota }))
vi.mock('@/lib/proxmox/tasks', () => ({ waitForTask: vi.fn(), waitForTaskStopped: m.waitForTaskStopped }))
vi.mock('@/lib/tenant/vmidRange', () => ({ checkVmidAgainstTenantRange: m.checkVmidAgainstTenantRange }))
vi.mock('@/lib/tenant/infraScope', () => ({ getTenantInfrastructureScope: m.getTenantInfrastructureScope }))
vi.mock('@/lib/cache/guestSetRefresh', () => ({ refreshCachedGuests: vi.fn() }))
vi.mock('@/lib/vdc/vnets', async (io) => ({
  ...(await io<typeof import('@/lib/vdc/vnets')>()),
  getAllowedNetworksForTenant: async () => null,
  resolveSubnetForBridge: async () => null,
}))
vi.mock('@/lib/gpu/vdcGuard', async (io) => ({ ...(await io<typeof import('@/lib/gpu/vdcGuard')>()), tenantAddsGpu: async () => 'none' }))

import { runWithBackgroundTenant } from '@/lib/tenant/background'

import { cloneGuestCore } from './cloneCore'

const vdc = { vdcId: 'vdc-1', poolName: 'vdc-msp-pool', quota: { maxVms: 20 }, storagePolicies: [] }

beforeEach(() => {
  Object.values(m).forEach(f => f.mockReset())
  m.checkVmidAgainstTenantRange.mockResolvedValue({ ok: true })
  m.getTenantInfrastructureScope.mockResolvedValue({ kind: 'provider' })
  m.resolveVdcForTenant.mockResolvedValue(vdc)
  m.checkAndReserveVdcQuota.mockResolvedValue({ allowed: true, release: m.release })
  m.waitForTaskStopped.mockResolvedValue({ stopped: true, exitstatus: 'OK' })
  m.pveFetch.mockImplementation(async (_c, path: string, opts?: any) => {
    if (opts?.method === 'POST') return 'UPID:pve1:00000001:00000001:00000001:qmclone:28600:root@pam:'
    if (String(path).endsWith('/config')) return { template: 1, cores: 1, memory: '64', scsi0: 'R177-Thin:base-28600-disk-0,size=1G' }
    return {}
  })
})

function clonePost() {
  const call = m.pveFetch.mock.calls.find(c => String(c[1]).endsWith('/clone') && c[2]?.method === 'POST')
  return new URLSearchParams(String(call?.[2]?.body ?? ''))
}

describe('cloneGuestCore', () => {
  it('clones a linked copy into the vDC pool without any request context', async () => {
    const deferred: Array<() => Promise<void>> = []
    const r = await runWithBackgroundTenant('t-msp', () => cloneGuestCore({
      conn: { id: 'c1' }, connectionId: 'c1', type: 'qemu', node: 'pve1', vmid: '28600',
      body: { newid: 28610, name: 'vdi-sales-1', full: 0 }, tenantId: 't-msp',
      defer: fn => { deferred.push(fn) },
    }))

    expect(r).toMatchObject({ ok: true, upid: expect.stringContaining("qmclone") })
    expect(clonePost().get('pool')).toBe('vdc-msp-pool')
    expect(clonePost().get('full')).toBe('0')
    expect(clonePost().get('name')).toBe('vdi-sales-1')
    expect(m.resolveVdcForTenant).toHaveBeenCalledWith('t-msp', 'c1', 'pve1')
    // The quota stays reserved until the clone task is seen stopped.
    expect(m.release).not.toHaveBeenCalled()
    expect(deferred).toHaveLength(1)
    await deferred[0]()
    expect(m.release).toHaveBeenCalledTimes(1)
  })

  it('hands back the 409 of a refused quota and releases nothing it did not reserve', async () => {
    m.checkAndReserveVdcQuota.mockResolvedValue({ allowed: false, violations: ['VMs: 6/6 used'], currentUsage: {}, release: m.release })
    const r = await cloneGuestCore({
      conn: { id: 'c1' }, connectionId: 'c1', type: 'qemu', node: 'pve1', vmid: '28600',
      body: { newid: 28611, full: 0 }, tenantId: 't-msp', defer: () => {},
    })

    expect(r.ok).toBe(false)
    if (r.ok === false) {
      expect(r.response.status).toBe(409)
      expect(await r.response.json()).toMatchObject({ error: 'Quota exceeded', violations: ['VMs: 6/6 used'] })
    }
    expect(clonePost().toString()).toBe('')
    expect(m.release).toHaveBeenCalledTimes(1)
  })
})
