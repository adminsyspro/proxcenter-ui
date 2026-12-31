/**
 * roadmap#285: the real dependencies of the VDI reconciler, PVE and the
 * inventory cache mocked at their module boundary.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  pveFetch: vi.fn<(...a: any[]) => Promise<any>>(),
  waitForTask: vi.fn<(...a: any[]) => Promise<void>>(),
  waitForTaskStopped: vi.fn<(...a: any[]) => Promise<any>>(),
  noteRecent: vi.fn(),
  cloneGuestCore: vi.fn<(...a: any[]) => Promise<any>>(),
  resolveTenantVmidRange: vi.fn<(...a: any[]) => Promise<any>>(),
  getUsedVmidsForTenant: vi.fn<(...a: any[]) => Promise<any>>(),
  forgetCachedGuest: vi.fn(),
  setCachedGuestStatus: vi.fn(),
  windowsState: vi.fn<(...a: any[]) => Promise<any>>(),
  configureRdp: vi.fn<(...a: any[]) => Promise<any>>(),
  readIdentity: vi.fn<(...a: any[]) => Promise<any>>(),
  guestOs: vi.fn<(...a: any[]) => Promise<any>>(),
  linuxState: vi.fn<(...a: any[]) => Promise<any>>(),
  configureLinux: vi.fn<(...a: any[]) => Promise<any>>(),
  linuxIdentity: vi.fn<(...a: any[]) => Promise<any>>(),
  templateOs: vi.fn<(...a: any[]) => Promise<any>>(),
  readDomain: vi.fn<(...a: any[]) => Promise<any>>(),
  joinDomain: vi.fn<(...a: any[]) => Promise<any>>(),
  renewMachinePassword: vi.fn<(...a: any[]) => Promise<any>>(),
  prepareAppsServer: vi.fn<(...a: any[]) => Promise<any>>(),
  readServer: vi.fn<(...a: any[]) => Promise<any>>(),
  publishApps: vi.fn<(...a: any[]) => Promise<any>>(),
  changeServerMembers: vi.fn<(...a: any[]) => Promise<any>>(),
  desktopAddress: vi.fn<(...a: any[]) => Promise<any>>(),
  lookAtSession: vi.fn<(...a: any[]) => Promise<any>>(),
  signOutCut: vi.fn<(...a: any[]) => Promise<any>>(),
  getInventorySWR: vi.fn<(...a: any[]) => Promise<any>>(),
  tryAcquireLease: vi.fn<(...a: any[]) => Promise<boolean>>(),
  releaseLease: vi.fn<(...a: any[]) => Promise<void>>(),
  runVdiPass: vi.fn<(...a: any[]) => Promise<any>>(),
}))

vi.mock('@/lib/proxmox/client', () => ({ pveFetch: m.pveFetch }))
vi.mock('@/lib/proxmox/tasks', () => ({ waitForTask: m.waitForTask, waitForTaskStopped: m.waitForTaskStopped }))
vi.mock('@/lib/guests/cloneCore', () => ({ cloneGuestCore: m.cloneGuestCore }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: async (id: string) => ({ id }) }))
vi.mock('@/lib/tenant/vmidRange', async (io) => ({
  ...(await io<typeof import('@/lib/tenant/vmidRange')>()),
  resolveTenantVmidRange: m.resolveTenantVmidRange,
  getUsedVmidsForTenant: m.getUsedVmidsForTenant,
  noteRecentVmidAllocation: m.noteRecent,
}))
vi.mock('@/lib/cache/inventoryCache', () => ({ forgetCachedGuest: m.forgetCachedGuest, setCachedGuestStatus: m.setCachedGuestStatus }))
vi.mock('./windowsGuest', () => ({ AGENT_SILENT: 'agent_silent', windowsState: m.windowsState, configureRdp: m.configureRdp, readIdentity: m.readIdentity, readDomain: m.readDomain, joinDomain: m.joinDomain, renewMachinePassword: m.renewMachinePassword, prepareAppsServer: m.prepareAppsServer, readServer: m.readServer, publishApps: m.publishApps, changeServerMembers: m.changeServerMembers }))
vi.mock('./guestSession', () => ({ lookAtSession: m.lookAtSession, signOutCut: m.signOutCut }))
vi.mock('./linuxGuest', async (io) => ({ desktopSystem: (await io<typeof import('./linuxGuest')>()).desktopSystem, guestOs: m.guestOs, linuxState: m.linuxState, configureLinux: m.configureLinux, linuxIdentity: m.linuxIdentity }))
vi.mock('./templateOs', () => ({ templateOs: m.templateOs }))
vi.mock('./desktopAddress', () => ({ desktopAddress: m.desktopAddress }))
vi.mock('@/lib/tenant/infraScope', () => ({ getTenantInfrastructureScope: async () => ({ kind: 'provider' }) }))
vi.mock('@/lib/inventory/fetchRawInventory', () => ({ getInventorySWR: m.getInventorySWR }))
vi.mock('@/lib/scheduler/lease', () => ({ tryAcquireLease: m.tryAcquireLease, releaseLease: m.releaseLease }))
vi.mock('@/lib/tenant', () => ({ DEFAULT_TENANT_ID: 'default' }))
vi.mock('./reconciler', async (io) => ({ ...(await io<typeof import('./reconciler')>()), runVdiPass: m.runVdiPass }))

import { LogoffAgentUnavailable } from './logoff'
import { VdiRefusal } from './reconciler'
import { defaultVdiDeps, readNodeCapacities, startVdiReconciler, withoutVm } from './reconcilerRuntime'

const pool = { id: 'p1', tenantId: 't1', connectionId: 'c1', templateVmid: 28600, templateNode: 'pve1', targetNode: null, domainId: null } as any

beforeEach(() => {
  Object.values(m).forEach(f => f.mockReset())
  m.resolveTenantVmidRange.mockResolvedValue(null)
  m.waitForTask.mockResolvedValue(undefined)
  m.waitForTaskStopped.mockResolvedValue({ stopped: true, exitstatus: 'OK' })
  m.releaseLease.mockResolvedValue(undefined)
})

describe('nextVmid', () => {
  it('asks PVE for the next id and skips the ones this pass already took', async () => {
    m.pveFetch.mockResolvedValue('28610')
    expect(await defaultVdiDeps('h').nextVmid(pool, new Set([28610, 28611]))).toBe(28612)
  })

  it('picks in the tenant range, scanning the tenant once per pass', async () => {
    m.resolveTenantVmidRange.mockResolvedValue({ start: 500, end: 503 })
    m.getUsedVmidsForTenant.mockResolvedValue({ used: new Set([500]), unreachable: [] })
    const deps = defaultVdiDeps('h')
    expect(await deps.nextVmid(pool, new Set([501]))).toBe(502)
    expect(m.noteRecent).toHaveBeenCalledWith('t1', 502)
    expect(await deps.nextVmid(pool, new Set([501, 502]))).toBe(503)
    expect(await deps.nextVmid(pool, new Set([501, 502, 503]))).toBeNull()
    expect(m.getUsedVmidsForTenant).toHaveBeenCalledTimes(1)
  })

  it('fails closed when a cluster of the tenant could not be scanned', async () => {
    m.resolveTenantVmidRange.mockResolvedValue({ start: 500, end: 503 })
    m.getUsedVmidsForTenant.mockResolvedValue({ used: new Set(), unreachable: ['PVE-DR'] })
    await expect(defaultVdiDeps('h').nextVmid(pool, new Set())).rejects.toThrow('vmid_scan_failed')
  })
})

describe('cloneDesktop', () => {
  it('asks for a linked clone without storage and waits for the task on the source node', async () => {
    m.cloneGuestCore.mockResolvedValue({ ok: true, upid: 'UPID:pve1:x', result: 'UPID:pve1:x' })
    await defaultVdiDeps('h').cloneDesktop({ ...pool, targetNode: 'pve2', targetStorage: 'ceph' }, 28610, 'vdi-sales-1')
    const input = m.cloneGuestCore.mock.calls[0][0]
    expect(input).toMatchObject({ connectionId: 'c1', type: 'qemu', node: 'pve1', vmid: '28600', tenantId: 't1', body: { newid: 28610, name: 'vdi-sales-1', full: 0 } })
    expect(input.body).not.toHaveProperty('storage')
    expect(input.body).not.toHaveProperty('target')
    expect(m.waitForTaskStopped).toHaveBeenCalledWith({ id: 'c1' }, 'pve1', 'UPID:pve1:x', expect.objectContaining({ timeoutMs: expect.any(Number) }))
  })

  it('reports the exit status of a clone task that failed, and a clone that never ended', async () => {
    m.cloneGuestCore.mockResolvedValue({ ok: true, upid: 'UPID:pve1:x', result: 'UPID:pve1:x' })
    m.waitForTaskStopped.mockResolvedValueOnce({ stopped: true, exitstatus: "can't lock file '/var/lock/x' - got timeout" })
    await expect(defaultVdiDeps('h').cloneDesktop(pool, 28610, 'x')).rejects.toThrow('got timeout')
    m.waitForTaskStopped.mockResolvedValueOnce({ stopped: false })
    await expect(defaultVdiDeps('h').cloneDesktop(pool, 28610, 'x')).rejects.toThrow('clone_timeout')
  })

  it('takes a clone that already exists under our VMID and name as done (a retry after a dropped answer)', async () => {
    m.cloneGuestCore.mockRejectedValue(new Error("unable to create VM 28610: config file already exists"))
    m.pveFetch.mockResolvedValue({ name: 'vdi-sales-1' })
    await expect(defaultVdiDeps('h').cloneDesktop(pool, 28610, 'vdi-sales-1')).resolves.toBeUndefined()
    m.pveFetch.mockResolvedValue({ name: 'someone-else' })
    await expect(defaultVdiDeps('h').cloneDesktop(pool, 28610, 'vdi-sales-1')).rejects.toThrow('already exists')
  })

  it('turns a refusal of the clone into a VdiRefusal carrying its reason', async () => {
    m.cloneGuestCore.mockResolvedValue({ ok: false, response: Response.json({ error: 'Quota exceeded', violations: ['VMs: 6/6 used'] }, { status: 409 }) })
    const err = await defaultVdiDeps('h').cloneDesktop(pool, 28610, 'x').catch(e => e)
    expect(err).toBeInstanceOf(VdiRefusal)
    expect(err.message).toBe('Quota exceeded: VMs: 6/6 used')
    expect(m.waitForTask).not.toHaveBeenCalled()
  })
})

describe('destroyDesktop', () => {
  it('stops then destroys with its parameters in the URL', async () => {
    m.pveFetch.mockResolvedValueOnce('UPID:stop').mockResolvedValueOnce({ name: 'x', status: 'stopped' }).mockResolvedValueOnce('UPID:del')
    await defaultVdiDeps('h').destroyDesktop(pool, { vmid: 28610, node: 'pve1', name: 'x' })
    expect(m.pveFetch.mock.calls.map(c => c[1])).toEqual([
      '/nodes/pve1/qemu/28610/status/stop', '/nodes/pve1/qemu/28610/status/current', '/nodes/pve1/qemu/28610?purge=1&destroy-unreferenced-disks=1',
    ])
    expect(m.pveFetch.mock.calls[2][2]).toEqual({ method: 'DELETE' })
    expect(m.forgetCachedGuest).toHaveBeenCalledWith('c1', 'qemu', 28610)
  })

  it('deletes nothing that took the VMID while the stop was waited for, nor without an answer', async () => {
    m.pveFetch.mockResolvedValueOnce('UPID:stop').mockResolvedValueOnce({ name: 'prod-db', status: 'stopped' })
    await expect(defaultVdiDeps('h').destroyDesktop(pool, { vmid: 28610, node: 'pve1', name: 'x' })).resolves.toBeUndefined()
    m.pveFetch.mockResolvedValueOnce('UPID:stop').mockResolvedValueOnce(null)
    await expect(defaultVdiDeps('h').destroyDesktop(pool, { vmid: 28610, node: 'pve1', name: 'x' })).rejects.toThrow('vm_status_unreadable')
    expect(m.pveFetch.mock.calls.filter(c => c[2]?.method === 'DELETE')).toEqual([])
  })

  it('accepts a VM that is already gone', async () => {
    m.pveFetch.mockRejectedValue(new Error("Configuration file 'nodes/pve1/qemu-server/28610.conf' does not exist"))
    await expect(defaultVdiDeps('h').destroyDesktop(pool, { vmid: 28610, node: 'pve1', name: 'x' })).resolves.toBeUndefined()
  })

  it('reports any other failure', async () => {
    m.pveFetch.mockRejectedValue(new Error("can't lock file - got timeout"))
    await expect(defaultVdiDeps('h').destroyDesktop(pool, { vmid: 28610, node: 'pve1', name: 'x' })).rejects.toThrow('got timeout')
  })
})

describe('the steps that prepare a desktop for RDP', () => {
  const d = { vmid: 28610, node: 'pve2', name: 'vdi-1' }
  const form = (call: any[]) => Object.fromEntries(new URLSearchParams(call[2].body))

  it('starts the VM and waits for the start task, also one that ends with warnings', async () => {
    m.pveFetch.mockResolvedValue('UPID:start')
    await defaultVdiDeps('h').startDesktop(pool, d)
    expect(m.pveFetch).toHaveBeenCalledWith({ id: 'c1' }, '/nodes/pve2/qemu/28610/status/start', expect.objectContaining({ method: 'POST' }))
    expect(m.waitForTask).toHaveBeenCalledWith({ id: 'c1' }, 'pve2', 'UPID:start', expect.objectContaining({ acceptWarnings: true, timeoutMs: 30_000 }))
    expect(m.setCachedGuestStatus).toHaveBeenCalledWith('c1', 'qemu', 28610, 'running')
  })

  it('takes a VM already running for started (a start whose end was not recorded)', async () => {
    m.pveFetch.mockResolvedValue('UPID:start')
    m.waitForTask.mockRejectedValue(new Error('PVE task failed: VM 28610 already running'))
    await expect(defaultVdiDeps('h').startDesktop(pool, d)).resolves.toBeUndefined()
  })

  it('reports a start that failed', async () => {
    m.pveFetch.mockResolvedValue('UPID:start')
    m.waitForTask.mockRejectedValue(new Error('PVE task failed: no space'))
    await expect(defaultVdiDeps('h').startDesktop(pool, d)).rejects.toThrow('no space')
    expect(m.setCachedGuestStatus).not.toHaveBeenCalled()
  })

  it('asks Windows through the agent of that VM, with a signal that outlives the longest script', async () => {
    const limits = vi.spyOn(AbortSignal, 'timeout')
    const target = { conn: { id: 'c1' }, node: 'pve2', vmid: 28610 }
    m.guestOs.mockResolvedValue({ status: 'ok', type: 'windows' })
    m.windowsState.mockResolvedValue({ status: 'pending' })
    m.readIdentity.mockResolvedValue({ status: 'pending', detail: 'x' })
    m.configureRdp.mockResolvedValue({ ok: true })
    const deps = defaultVdiDeps('h')
    const known = {}
    await expect(deps.guestState(pool, d, known)).resolves.toEqual({ status: 'pending' })
    await expect(deps.guestIdentity(pool, d, known)).resolves.toEqual({ status: 'pending', detail: 'x' })
    await expect(deps.configureGuest(pool, d, known)).resolves.toEqual({ ok: true })
    expect(m.guestOs).toHaveBeenCalledExactlyOnceWith(target, expect.any(AbortSignal))
    expect(m.windowsState).toHaveBeenCalledWith(target, expect.any(AbortSignal))
    expect(m.readIdentity).toHaveBeenCalledWith(target, expect.any(AbortSignal))
    expect(m.configureRdp).toHaveBeenCalledWith(target, { computerName: 'vdi-1', managedAccount: true }, expect.any(AbortSignal))
    // The first call has a limit of its own: the three others keep all of theirs.
    expect(limits.mock.calls).toEqual([[15_000], [150_000], [150_000], [150_000]])
    limits.mockRestore()
    for (const call of [m.linuxState, m.configureLinux, m.linuxIdentity, m.templateOs]) expect(call).not.toHaveBeenCalled()
  })

  describe('which system a desktop runs', () => {
    const target = { conn: { id: 'c1' }, node: 'pve2', vmid: 28610 }
    const WINDOWS = [m.windowsState, m.configureRdp, m.readIdentity]
    const LINUX = [m.linuxState, m.configureLinux, m.linuxIdentity]
    const all = async (known: { system?: 'windows' | 'linux' | 'other' } = {}, of = pool) => {
      const deps = defaultVdiDeps('h')
      return [await deps.guestState(of, d, known), await deps.guestIdentity(of, d, known), await deps.configureGuest(of, d, known)]
    }
    beforeEach(() => {
      for (const f of [m.windowsState, m.linuxState]) f.mockResolvedValue({ status: 'ready' })
      for (const f of [m.readIdentity, m.linuxIdentity]) f.mockResolvedValue({ status: 'pending' })
      for (const f of [m.configureRdp, m.configureLinux]) f.mockResolvedValue({ ok: true })
    })

    it('gives a Linux desktop the Linux scripts only, and is asked once', async () => {
      m.guestOs.mockResolvedValue({ status: 'ok', type: 'linux' })
      const known = {}
      expect(await all(known)).toEqual([{ status: 'ready' }, { status: 'pending' }, { ok: true }])
      expect(known).toEqual({ system: 'linux' })
      expect(m.guestOs).toHaveBeenCalledTimes(1)
      expect(m.linuxState).toHaveBeenCalledExactlyOnceWith(target, expect.any(AbortSignal))
      expect(m.linuxIdentity).toHaveBeenCalledExactlyOnceWith(target, expect.any(AbortSignal))
      expect(m.configureLinux).toHaveBeenCalledExactlyOnceWith(target, { computerName: 'vdi-1' }, expect.any(AbortSignal))
      for (const f of WINDOWS) expect(f).not.toHaveBeenCalled()
    })

    it('says of another one that it is not Windows, and runs nothing there', async () => {
      m.guestOs.mockResolvedValue({ status: 'ok', type: 'other' })
      expect((await all())[0]).toEqual({ status: 'not_windows' })
      for (const f of [...WINDOWS, ...LINUX]) expect(f).not.toHaveBeenCalled()
    })

    it.each([[undefined], ['unreadable_answer']])('waits, and takes it for no system, while it is not known (%s)', async (detail) => {
      m.guestOs.mockResolvedValue({ status: 'pending', detail })
      const known = {}
      expect(await all(known)).toEqual([{ status: 'pending', detail }, { status: 'pending', detail }, { ok: false, detail: 'agent_silent' }])
      expect(known).toEqual({})
      expect(m.guestOs).toHaveBeenCalledTimes(3)
      for (const f of [...WINDOWS, ...LINUX, m.templateOs]) expect(f).not.toHaveBeenCalled()
    })

    it.each([
      ['agent_too_old', 'windows', WINDOWS, LINUX], ['agent_refused', 'windows', WINDOWS, LINUX],
      ['agent_too_old', 'linux', LINUX, WINDOWS], ['agent_refused', 'linux', LINUX, WINDOWS],
    ] as const)('takes the word of the template when the agent cannot say (%s): %s', async (detail, type, asked, not) => {
      m.guestOs.mockResolvedValue({ status: 'pending', detail })
      m.templateOs.mockResolvedValue({ type, name: null })
      await all()
      expect(m.templateOs).toHaveBeenCalledExactlyOnceWith(pool, { retryFailed: true })
      for (const f of asked) expect(f).toHaveBeenCalledTimes(1)
      for (const f of not) expect(f).not.toHaveBeenCalled()
    })

    it('waits when the template says nothing either: it may just not have been read', async () => {
      m.guestOs.mockResolvedValue({ status: 'pending', detail: 'agent_too_old' })
      m.templateOs.mockResolvedValue({ type: 'other', name: null })
      expect((await all())[0]).toEqual({ status: 'pending', detail: 'agent_too_old' })
      for (const f of [...WINDOWS, ...LINUX]) expect(f).not.toHaveBeenCalled()
    })

    it('lets the silence of Proxmox through', async () => {
      m.guestOs.mockRejectedValue(new Error('PVE 595'))
      await expect(defaultVdiDeps('h').guestState(pool, d, {})).rejects.toThrow('PVE 595')
    })
  })

  it('asks a desktop of a domain about it the same way, and makes its user no account of ours', async () => {
    const limits = vi.spyOn(AbortSignal, 'timeout')
    const target = { conn: { id: 'c1' }, node: 'pve2', vmid: 28610 }
    const input = { domain: 'corp.test', controller: 'dc1.corp.test', password: 'one-time' }
    for (const call of [m.configureRdp, m.joinDomain, m.renewMachinePassword]) call.mockResolvedValue({ ok: true })
    m.readDomain.mockResolvedValue({ status: 'pending' })
    const deps = defaultVdiDeps('h')
    const ofDomain = { ...pool, domainId: 'dom1' }
    await expect(deps.readDomain(ofDomain, d, 'dc1.corp.test')).resolves.toEqual({ status: 'pending' })
    await expect(deps.joinDomain(ofDomain, d, input)).resolves.toEqual({ ok: true })
    await expect(deps.renewMachinePassword(ofDomain, d, { domain: 'corp.test', controller: null })).resolves.toEqual({ ok: true })
    await deps.configureGuest(ofDomain, d, { system: 'windows' })
    expect(m.readDomain).toHaveBeenCalledWith(target, 'dc1.corp.test', expect.any(AbortSignal))
    expect(m.joinDomain).toHaveBeenCalledWith(target, input, expect.any(AbortSignal))
    expect(m.renewMachinePassword).toHaveBeenCalledWith(target, { domain: 'corp.test', controller: null }, expect.any(AbortSignal))
    expect(m.configureRdp).toHaveBeenCalledWith(target, { computerName: 'vdi-1', managedAccount: false }, expect.any(AbortSignal))
    expect(limits.mock.calls).toEqual(Array(4).fill([150_000]))
    limits.mockRestore()
  })

  it('gives a server the licence server of its pool, its applications and its accounts, and looks at it with the one it was last given', async () => {
    const limits = vi.spyOn(AbortSignal, 'timeout')
    const target = { conn: { id: 'c1' }, node: 'pve2', vmid: 28610 }
    m.prepareAppsServer.mockResolvedValue({ ok: true, state: 'installing' })
    m.readServer.mockResolvedValue({ status: 'pending' })
    m.publishApps.mockResolvedValue({ ok: true, missing: [] })
    const list = [{ alias: 'pxc-000000000001', name: 'Calc', path: 'C:\\calc.exe', args: null }]
    const deps = defaultVdiDeps('h')
    const apps = { ...pool, type: 'apps', licenseServer: 'new.corp.test', signOutMinutes: null, appsSignOutMinutes: 5 }
    await expect(deps.prepareAppsServer(apps, d)).resolves.toEqual({ ok: true, state: 'installing' })
    await expect(deps.readServer(apps, { ...d, licenseServer: 'old.corp.test', sessionRules: '1' })).resolves.toEqual({ status: 'pending' })
    expect(m.prepareAppsServer).toHaveBeenCalledExactlyOnceWith(target, expect.objectContaining({ licenseServer: 'new.corp.test', signOutMinutes: null, appsSignOutMinutes: 5 }), expect.any(AbortSignal))
    expect(m.readServer).toHaveBeenCalledExactlyOnceWith(target, { licenseServer: 'old.corp.test', appsSignOutMinutes: 1 }, expect.any(AbortSignal))
    await expect(deps.publishApps(apps, d, list, 7)).resolves.toEqual({ ok: true, missing: [] })
    expect(m.publishApps).toHaveBeenCalledExactlyOnceWith(target, { apps: list, revision: 7 }, expect.any(AbortSignal))
    const change = { domain: 'corp.test', add: [], remove: ['S-1-5-21-1-2-3-1104'] }
    m.changeServerMembers.mockResolvedValue({ ok: true, members: {}, removed: [], refused: {} })
    await expect(deps.changeServerMembers(apps, d, change)).resolves.toEqual({ ok: true, members: {}, removed: [], refused: {} })
    expect(m.changeServerMembers).toHaveBeenCalledExactlyOnceWith(target, change, expect.any(AbortSignal))
    expect(limits.mock.calls).toEqual(Array(4).fill([150_000]))
    limits.mockRestore()
  })

  it('looks for the address inside the networks of the pool, for its tenant', async () => {
    m.desktopAddress.mockResolvedValue({ address: '10.42.0.5' })
    await expect(defaultVdiDeps('h').desktopAddress({ ...pool, desktopNetworks: ['10.42.0.0/24'] }, d)).resolves.toEqual({ address: '10.42.0.5' })
    expect(m.desktopAddress).toHaveBeenCalledWith({ id: 'c1' }, 'pve2', 28610, { tenantId: 't1', networks: ['10.42.0.0/24'] }, expect.any(AbortSignal))
  })

  it('asks for a clean shutdown, forced after 120 s, and does not wait for it', async () => {
    m.pveFetch.mockResolvedValue('UPID:shutdown')
    await defaultVdiDeps('h').shutdownDesktop(pool, d)
    expect(m.pveFetch.mock.calls[0][1]).toBe('/nodes/pve2/qemu/28610/status/shutdown')
    expect(form(m.pveFetch.mock.calls[0])).toEqual({ timeout: '120', forceStop: '1' })
    expect(m.waitForTask).not.toHaveBeenCalled()
  })

  it('never cuts a desktop that has a user: its system takes the time it needs', async () => {
    m.pveFetch.mockResolvedValue('UPID:shutdown')
    await defaultVdiDeps('h').askShutdown(pool, d)
    expect(m.pveFetch.mock.calls[0][1]).toBe('/nodes/pve2/qemu/28610/status/shutdown')
    expect(form(m.pveFetch.mock.calls[0])).toEqual({ timeout: '300' })
  })

  it('forces the VM off', async () => {
    m.pveFetch.mockResolvedValue('UPID:stop')
    await defaultVdiDeps('h').stopDesktop(pool, d)
    expect(m.pveFetch.mock.calls[0][1]).toBe('/nodes/pve2/qemu/28610/status/stop')
    expect(m.waitForTask).toHaveBeenCalledWith({ id: 'c1' }, 'pve2', 'UPID:stop', expect.anything())
    expect(m.setCachedGuestStatus).toHaveBeenCalledWith('c1', 'qemu', 28610, 'stopped')
  })

  it('takes a VM that is not running for stopped, and reports any other refusal', async () => {
    m.pveFetch.mockRejectedValue(new Error('PVE 500: VM 28610 not running'))
    await expect(defaultVdiDeps('h').stopDesktop(pool, d)).resolves.toBeUndefined()
    await expect(defaultVdiDeps('h').shutdownDesktop(pool, d)).resolves.toBeUndefined()
    m.pveFetch.mockRejectedValue(new Error('PVE 403: Permission check failed'))
    await expect(defaultVdiDeps('h').stopDesktop(pool, d)).rejects.toThrow('403')
    await expect(defaultVdiDeps('h').shutdownDesktop(pool, d)).rejects.toThrow('403')
  })

  it('knows a stopped VM from its own status, and no longer shows it running', async () => {
    m.pveFetch.mockResolvedValue({ status: 'running' })
    await expect(defaultVdiDeps('h').desktopStopped(pool, d)).resolves.toBe(false)
    expect(m.setCachedGuestStatus).not.toHaveBeenCalled()
    m.pveFetch.mockResolvedValue({ status: 'stopped' })
    await expect(defaultVdiDeps('h').desktopStopped(pool, d)).resolves.toBe(true)
    expect(m.pveFetch.mock.calls[0][1]).toBe('/nodes/pve2/qemu/28610/status/current')
    expect(m.setCachedGuestStatus).toHaveBeenCalledWith('c1', 'qemu', 28610, 'stopped')
  })

  it('does not take an answer without a status for a running VM', async () => {
    for (const odd of [null, {}, '']) {
      m.pveFetch.mockResolvedValue(odd)
      await expect(defaultVdiDeps('h').desktopStopped(pool, d)).rejects.toThrow('vm_status_unreadable')
    }
  })
})

describe('withoutVm', () => {
  const list = '/cluster/resources?type=vm'
  const D = [{ id: 'gone', vmid: 1, name: 'vdi-1' }, { id: 'back', vmid: 2, name: 'vdi-2' }, { id: 'another', vmid: 3, name: 'vdi-3' }, { id: 'off', vmid: 4, name: 'vdi-4' }]

  it('takes a VM of another name for another one, and one that does not say its name for its own', async () => {
    m.pveFetch.mockImplementation(async (_c, path: string) => {
      if (path === list) return [2, 3, 4].map(vmid => ({ vmid, node: 'pve1', type: 'qemu' }))
      const name = ({ '/nodes/pve1/qemu/2/status/current': 'vdi-2', '/nodes/pve1/qemu/3/status/current': 'mail' } as Record<string, string>)[path]
      if (!name) throw new Error('PVE 595 no route to host')
      return { name, status: 'stopped' }
    })
    await expect(withoutVm(pool, D)).resolves.toEqual(['gone', 'another'])
  })

  it('never reads an odd list as no VM at all, nor an empty one: a cluster has at least the template', async () => {
    for (const odd of [null, {}, '', []]) {
      m.pveFetch.mockResolvedValue(odd)
      await expect(withoutVm(pool, D)).rejects.toThrow('cluster_resources_unreadable')
    }
  })
})

describe('guestOnPve', () => {
  const rows = [{ vmid: 28610, node: 'pve2', name: 'vdi-1', type: 'qemu' }, { vmid: 28611, node: 'pve1', name: 'ct', type: 'lxc' }]

  /** The cluster list, whose names Proxmox refreshes every few seconds only, and the VMs where they really are. */
  const cluster = (vms: Record<string, string>) => m.pveFetch.mockImplementation(async (_c, path: string) => {
    if (path === '/cluster/resources?type=vm') return rows
    const name = vms[path]
    if (!name) throw new Error(`PVE 500 ${path}: Configuration file 'nodes/x/qemu-server/28610.conf' does not exist`)
    return { name, status: 'stopped' }
  })
  const asked = () => m.pveFetch.mock.calls.map(c => c[1])

  it('takes the node from the cluster and the name from the VM itself', async () => {
    cluster({ '/nodes/pve2/qemu/28610/status/current': 'prod-db' })
    await expect(defaultVdiDeps('h').guestOnPve(pool, 28610)).resolves.toEqual({ node: 'pve2', name: 'prod-db' })
  })

  it('asks the node it is told first, and the cluster only when the VM is not there', async () => {
    cluster({ '/nodes/pve2/qemu/28610/status/current': 'vdi-1' })
    await expect(defaultVdiDeps('h').guestOnPve(pool, 28610, 'pve2')).resolves.toEqual({ node: 'pve2', name: 'vdi-1' })
    expect(asked()).toEqual(['/nodes/pve2/qemu/28610/status/current'])
    await expect(defaultVdiDeps('h').guestOnPve(pool, 28610, 'pve1')).resolves.toEqual({ node: 'pve2', name: 'vdi-1' })
    expect(asked().slice(1)).toEqual(['/nodes/pve1/qemu/28610/status/current', '/cluster/resources?type=vm', '/nodes/pve2/qemu/28610/status/current'])
  })

  it('answers null for a VMID that is not a qemu VM of the cluster', async () => {
    cluster({})
    await expect(defaultVdiDeps('h').guestOnPve(pool, 28611)).resolves.toBeNull()
    await expect(defaultVdiDeps('h').guestOnPve(pool, 28611, 'pve1')).resolves.toBeNull()
    await expect(defaultVdiDeps('h').guestOnPve(pool, 99999)).resolves.toBeNull()
  })

  it('throws when the VM does not say its name, or its node does not answer', async () => {
    for (const odd of [null, {}, '']) {
      m.pveFetch.mockResolvedValue(odd)
      await expect(defaultVdiDeps('h').guestOnPve(pool, 28610, 'pve2')).rejects.toThrow('vm_status_unreadable')
    }
    m.pveFetch.mockRejectedValue(new Error('PVE 595 /nodes/pve2: no route to host'))
    await expect(defaultVdiDeps('h').guestOnPve(pool, 28610, 'pve2')).rejects.toThrow('595')
  })

  it('throws on an answer that is not a list, or an empty one, instead of reading it as no such VM', async () => {
    for (const odd of [null, undefined, '', { data: [] }, []]) {
      m.pveFetch.mockResolvedValue(odd)
      await expect(defaultVdiDeps('h').guestOnPve(pool, 28610)).rejects.toThrow('cluster_resources_unreadable')
    }
  })

  it('throws when the cluster cannot be read', async () => {
    m.pveFetch.mockRejectedValue(new Error('ECONNREFUSED'))
    await expect(defaultVdiDeps('h').guestOnPve(pool, 28610)).rejects.toThrow('ECONNREFUSED')
  })
})

describe('readGuests', () => {
  const inventory = (status: string) => ({ raw: { clusters: [{ id: 'c1', status, nodes: [{ node: 'pve1', guests: [
    { vmid: '28600', node: 'pve1', status: 'stopped', template: 1, type: 'qemu' },
    { vmid: 28610, node: 'pve1', status: 'running', type: 'qemu' },
  ] }] }] }, cached: true })

  it('maps the guests of the connection from the inventory cache', async () => {
    m.getInventorySWR.mockResolvedValue(inventory('online'))
    const g = await defaultVdiDeps('h').readGuests('c1')
    expect(g?.get(28600)).toEqual({ node: 'pve1', status: 'stopped', template: true, type: 'qemu', pool: null, name: undefined, cpu: undefined, maxcpu: undefined, mem: undefined, maxmem: undefined, uptime: undefined })
    expect(g?.get(28610)).toEqual({ node: 'pve1', status: 'running', template: false, type: 'qemu', pool: null, name: undefined, cpu: undefined, maxcpu: undefined, mem: undefined, maxmem: undefined, uptime: undefined })
  })

  it('judges nothing on an offline or unknown connection', async () => {
    m.getInventorySWR.mockResolvedValue(inventory('offline'))
    expect(await defaultVdiDeps('h').readGuests('c1')).toBeNull()
    expect(await defaultVdiDeps('h').readGuests('c-unknown')).toBeNull()
  })
})

describe('the rules of the sessions', () => {
  const target = { conn: { id: 'c1' }, node: 'pve2', vmid: 28610 }
  const windows = { vmid: 28610, node: 'pve2', name: 'vdi-1', machineSid: 'S-1-5-21-1-2-3' } as any
  const linux = { ...windows, machineSid: '0123456789abcdef0123456789abcdef' }
  const no = { signedIn: false, connected: false, upForMs: 1 }
  const yes = { ...no, signedIn: true }
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })
  const signOut = async (d: any) => {
    const answer = defaultVdiDeps('h').signOutDesktop(pool, d).catch((e: Error) => e.message)
    await vi.advanceTimersByTimeAsync(40_000)
    return answer
  }

  it('sign out in the way of each system, and wait until nobody is there', async () => {
    m.signOutCut.mockResolvedValue(true)
    m.lookAtSession.mockResolvedValueOnce(yes).mockResolvedValueOnce({ silent: true }).mockResolvedValue(no)
    expect(await signOut(windows)).toBe('signed_out')
    expect(m.signOutCut).toHaveBeenCalledExactlyOnceWith(target, false, expect.any(AbortSignal))
    expect(m.lookAtSession).toHaveBeenCalledTimes(3)
    expect(await signOut(linux)).toBe('signed_out')
    expect(m.signOutCut).toHaveBeenLastCalledWith(target, true, expect.any(AbortSignal))
    expect(m.lookAtSession).toHaveBeenLastCalledWith(target, true, expect.any(AbortSignal))
  })

  it('tell a user who has it on screen, or is still there, from a desktop that says nothing, and from a failure', async () => {
    m.signOutCut.mockResolvedValueOnce(false)
    expect(await signOut(windows)).toBe('connected')
    expect(m.lookAtSession).not.toHaveBeenCalled()
    m.signOutCut.mockResolvedValue(true)
    m.lookAtSession.mockResolvedValue(yes)
    expect(await signOut(windows)).toBe('still_there')
    m.lookAtSession.mockResolvedValue({ silent: true })
    expect(await signOut(windows)).toBe('silent')
    m.signOutCut.mockRejectedValueOnce(new LogoffAgentUnavailable('silent'))
    expect(await signOut(windows)).toBe('silent')
    m.signOutCut.mockRejectedValueOnce(new Error('PVE 500'))
    expect(await signOut(windows)).toBe('PVE 500')
  })

  it('know nothing of who is there when the desktop does not say it', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
    m.lookAtSession.mockResolvedValueOnce(yes).mockResolvedValueOnce({ silent: true }).mockResolvedValueOnce({ silent: true, detail: 'script_failed' })
    const { lookAtDesktop } = defaultVdiDeps('h')
    expect([await lookAtDesktop(pool, linux), await lookAtDesktop(pool, linux), await lookAtDesktop(pool, linux)]).toEqual([yes, null, null])
    expect(warned).toHaveBeenCalledTimes(1)
    warned.mockRestore()
  })

  it('count the memory of the nodes that say it, and of no cluster that is away', async () => {
    const inventory = (status: string) => ({ raw: { clusters: [{ id: 'c1', status, nodes: [{ node: 'pve1', maxmem: 64000, guests: [] }, { node: 'pve2', guests: [] }] }] }, cached: true })
    m.getInventorySWR.mockResolvedValue(inventory('online'))
    expect(await defaultVdiDeps('h').nodeMemory(pool)).toEqual(new Map([['pve1', 64000]]))
    m.getInventorySWR.mockResolvedValue(inventory('offline'))
    await expect(defaultVdiDeps('h').nodeMemory(pool)).rejects.toThrow('does not answer')
  })
})

describe('startVdiReconciler', () => {
  it('runs a first pass after the delay, then one per tick, and gives the lease back on stop', async () => {
    vi.useFakeTimers()
    m.runVdiPass.mockResolvedValue({ leader: true })
    const stop = startVdiReconciler({ initialDelayMs: 100, tickMs: 1000 })
    await vi.advanceTimersByTimeAsync(99)
    expect(m.runVdiPass).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(m.runVdiPass).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1000)
    expect(m.runVdiPass).toHaveBeenCalledTimes(2)
    stop()
    expect(m.releaseLease).toHaveBeenCalledWith('vdi-reconciler', expect.any(String))
    vi.useRealTimers()
  })
})

describe('readNodeCapacities', () => {
  const inventory = (status: string) => ({ raw: { clusters: [{ id: 'c1', status, nodes: [{ node: 'pve1', maxcpu: 16, maxmem: 64000, guests: [] }, { node: 'pve2', guests: [] }] }] }, cached: true })

  it('reads the cores and memory of each node from the inventory cache', async () => {
    m.getInventorySWR.mockResolvedValue(inventory('online'))
    const c = await readNodeCapacities('c1')
    expect(c?.get('pve1')).toEqual({ cpu: 16, mem: 64000 })
    expect(c?.get('pve2')).toEqual({ cpu: null, mem: null })
  })

  it('says nothing for an offline or unknown connection', async () => {
    m.getInventorySWR.mockResolvedValue(inventory('offline'))
    expect(await readNodeCapacities('c1')).toBeNull()
    expect(await readNodeCapacities('c-unknown')).toBeNull()
  })
})
