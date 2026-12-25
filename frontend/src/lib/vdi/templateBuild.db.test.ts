/**
 * roadmap#285: a Windows template built from a VM. The rows, the reconciler, its
 * real Proxmox calls and the clone core are the real ones; Proxmox itself is
 * __tests__/fakePve.ts and Windows is a set of fakes.
 *
 * After every test, whatever happened in it: the source VM is as it was, and no
 * call but reads and the clone ever named its VMID.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, truncate } from '@/__tests__/setup/prisma-test'

const m = vi.hoisted(() => ({
  pve: null as any,
  windowsState: vi.fn<(...a: any[]) => Promise<any>>(),
  startSysprep: vi.fn<(...a: any[]) => Promise<any>>(),
  sysprepFailure: vi.fn<(...a: any[]) => Promise<any>>(),
  refreshCachedGuests: vi.fn(async () => {}),
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest }))
vi.mock('@/lib/proxmox/client', async (io) => ({ ...(await io<typeof import('@/lib/proxmox/client')>()), pveFetch: (...a: [unknown, string, any]) => m.pve.fetch(...a) }))
vi.mock('@/lib/connections/getConnection', async (io) => ({ ...(await io<typeof import('@/lib/connections/getConnection')>()), getConnectionById: async (id: string) => ({ id }) }))
vi.mock('@/lib/cache/guestSetRefresh', () => ({ refreshCachedGuests: m.refreshCachedGuests }))
vi.mock('./windowsGuest', async (io) => ({ ...(await io<typeof import('./windowsGuest')>()), windowsState: m.windowsState, startSysprep: m.startSysprep, sysprepFailure: m.sysprepFailure }))

const { FakePve } = await import('./__tests__/fakePve')
const { runVdiPass, newReconcilerMemory } = await import('./reconciler')
const { defaultVdiDeps } = await import('./reconcilerRuntime')
const { startBuild } = await import('./templateBuildStart')
const { isBuildCopy } = await import('./templateBuildCopy')
const { beginProvisioning, resetGuestProvisioning } = await import('@/lib/vdc/guestProvisioning')

type Deps = Parameters<typeof runVdiPass>[0]

const NOW = new Date('2026-12-26T10:00:00Z')
const MIN = 60_000
const SOURCE = 100
const COPY = 500
const NETS = {
  net0: 'virtio=BC:24:11:AA:BB:CC,bridge=vmbr0,firewall=1,mtu=1400,queues=4,rate=100,tag=42',
  net1: 'e1000=BC:24:11:AA:BB:CD,bridge=vnet1,link_down=1',
}
const ADMIN = { id: 'admin', tenantId: 'default' }
const INPUT = { connectionId: 'c1', sourceVmid: SOURCE, sourceNode: 'pve1', name: 'win-tpl' }

let pve: InstanceType<typeof FakePve>
let clock: Date
let deps: Deps
let source: ReturnType<InstanceType<typeof FakePve>['add']>
let before: string

const tick = (ms: number) => { clock = new Date(clock.getTime() + ms) }
/** One pass of the reconciler, 30 s after the previous one. */
const pass = async (ms = 30_000) => { tick(ms); return runVdiPass(deps) }
/** ProxCenter is started again: what it held in memory is gone. */
const restarted = () => { deps = { ...deps, memory: newReconcilerMemory() }; resetGuestProvisioning() }
const row = (id: string) => prismaTest.vdiTemplateBuild.findUnique({ where: { id } })
const copy = () => pve.vms.get(COPY)!
const cloneEnds = (exit = 'OK') => pve.task('qmclone').end(exit)
const audits = () => vi.mocked(deps.audit).mock.calls.map(c => c[0])
const failures = () => audits().filter(a => a.status === 'failure')

async function begun(input: Record<string, unknown> = {}) {
  const r = await startBuild(ADMIN, { ...INPUT, ...input }, () => clock)
  if (r.ok === false) throw new Error(`refused: ${r.code}`)
  return r.build.id
}
/** A build taken to `step` by the passes themselves. */
async function at(step: 'copy' | 'boot' | 'sysprep' | 'wait_off' | 'convert', input: Record<string, unknown> = {}) {
  const id = await begun(input)
  if (step === 'copy') return id
  cloneEnds()
  await pass()
  await pass()
  if (step === 'boot') return id
  await pass()
  if (step === 'sysprep') return id
  await pass()
  if (step === 'wait_off') return id
  copy().status = 'stopped'
  await pass()
  return id
}

beforeEach(async () => {
  await truncate(['vdi_sessions', 'vdi_entitlements', 'vdi_desktops', 'vdi_pools', 'vdi_users', 'vdi_realms', 'vdi_template_builds'])
  await prismaTest.vdc.deleteMany({})
  await prismaTest.tenant.upsert({ where: { id: 'default' }, update: {}, create: { id: 'default', name: 'Default', slug: 'default', createdAt: NOW, updatedAt: NOW } as any })
  for (const id of ['c1', 'c2']) {
    if (await prismaTest.connection.findUnique({ where: { id } })) continue
    await prismaTest.$transaction([
      prismaTest.connection.create({ data: { id, name: `PVE ${id}`, type: 'pve', baseUrl: 'https://pve:8006', apiTokenEnc: 'x' } }),
      prismaTest.providerConnection.create({ data: { connectionId: id } }),
    ])
  }
  await prismaTest.connection.updateMany({ where: { id: { in: ['c1', 'c2'] } }, data: { tenantId: 'default' } })
  clock = NOW
  pve = m.pve = new FakePve()
  pve.now = () => clock
  source = pve.add({
    vmid: SOURCE,
    config: {
      name: 'win-office', ostype: 'win11', agent: 'enabled=1,fstrim_cloned_disks=1', cores: 4, memory: '8192', onboot: 1, protection: 1, description: 'Office 2024\n', ...NETS,
      scsi0: 'local-lvm:vm-100-disk-0,size=60G', efidisk0: 'local-lvm:vm-100-disk-1,size=4M', tpmstate0: 'local-lvm:vm-100-disk-2,size=4M', ide2: 'isos:iso/virtio.iso,media=cdrom',
      snapshots: { clean: { scsi0: 'local-lvm:vm-100-disk-0,size=60G' } }, parent: 'clean',
    },
  })
  before = JSON.stringify(source)
  m.windowsState.mockReset().mockResolvedValue({ status: 'ready', edition: 'Professional', build: 26100, domainJoined: false, bitlocker: false })
  m.startSysprep.mockReset().mockResolvedValue({ ok: true })
  m.sysprepFailure.mockReset().mockResolvedValue(null)
  m.refreshCachedGuests.mockClear()
  resetGuestProvisioning()
  deps = {
    ...defaultVdiDeps('test'),
    licensed: async () => true, acquireLease: vi.fn(async () => true), readGuests: async () => null,
    audit: vi.fn(async () => 'a'), now: () => clock, queue: { retries: 0, backoffMs: [0] }, memory: newReconcilerMemory(),
  }
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  vi.restoreAllMocks()
  expect(JSON.stringify(source)).toBe(before)
  for (const c of pve.writes(SOURCE)) expect(`${c.method} ${c.path}`).toBe(`POST /nodes/pve1/qemu/${SOURCE}/clone`)
  // Nothing of Windows was ever asked of it either.
  for (const f of [m.windowsState, m.startSysprep, m.sysprepFailure]) for (const [target] of f.mock.calls) expect(target.vmid).not.toBe(SOURCE)
})

// The other files count the connections, and the passes of the reconciler find the builds.
afterAll(async () => {
  await truncate(['vdi_template_builds'])
  await prismaTest.$transaction([
    prismaTest.providerConnection.deleteMany({ where: { connectionId: 'c2' } }),
    prismaTest.connection.deleteMany({ where: { id: 'c2' } }),
  ])
})

describe('a template built from a VM', () => {
  it('goes from the copy to the template, one step per pass', async () => {
    const id = await begun()
    expect(await row(id)).toMatchObject({ step: 'copy', stepAt: NOW, vmid: COPY, node: 'pve1', name: 'win-tpl', createdBy: 'admin', error: null, upid: expect.stringContaining('qmclone') })
    expect(pve.writes()).toEqual([expect.objectContaining({ method: 'POST', path: `/nodes/pve1/qemu/${SOURCE}/clone`, params: expect.objectContaining({ newid: String(COPY), name: 'win-tpl', full: '1' }) })])

    // As long as the task runs, however long that is.
    for (const ms of [30_000, 20 * MIN, 3 * 60 * MIN]) await pass(ms)
    expect(await row(id)).toMatchObject({ step: 'copy', error: null })
    expect(pve.writes()).toHaveLength(1)

    cloneEnds()
    await pass()
    expect(await row(id)).toMatchObject({ step: 'copy' })
    expect(copy().config).toMatchObject({ net0: expect.stringContaining('link_down=1'), net1: expect.stringContaining('link_down=1') })
    expect(copy().config).not.toHaveProperty('onboot')
    expect(copy().status).toBe('stopped')

    await pass()
    expect(await row(id)).toMatchObject({ step: 'boot', stepAt: clock, upid: null })
    expect(copy().status).toBe('running')
    expect(m.windowsState).not.toHaveBeenCalled()

    m.windowsState.mockResolvedValueOnce({ status: 'pending' })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'boot' })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'sysprep' })
    expect(m.startSysprep).not.toHaveBeenCalled()

    await pass()
    expect(await row(id)).toMatchObject({ step: 'wait_off' })
    expect(m.startSysprep).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ node: 'pve1', vmid: COPY }), { adminPassword: expect.any(String) }, expect.any(AbortSignal))
    await pass()
    expect(await row(id)).toMatchObject({ step: 'wait_off' })

    copy().status = 'stopped'
    await pass()
    expect(await row(id)).toMatchObject({ step: 'convert' })
    await pass()
    await pass()
    expect(await row(id)).toMatchObject({ step: 'done', error: null, errorDetail: null })
    expect(copy()).toMatchObject({ status: 'stopped', config: { template: 1, name: 'win-tpl', scsi0: expect.stringContaining('base-500'), tpmstate0: expect.stringContaining('base-500') } })
    // Its cards are those of the source, but for the MAC Proxmox gave the copy.
    const mac = (net: string) => net.replace(/([0-9A-F]{2}:){5}[0-9A-F]{2}/, '')
    expect([copy().config.net0, copy().config.net1].map(mac)).toEqual([NETS.net0, NETS.net1].map(mac))
    expect(copy().config.description).toContain('Office 2024')
    expect(m.refreshCachedGuests).toHaveBeenCalled()
    expect(audits()).toEqual([expect.objectContaining({
      action: 'vdi.template.build', category: 'vdi', tenantId: 'default', resourceType: 'vdi_template_build', resourceId: id, resourceName: 'win-tpl',
      details: { phase: 'done', connectionId: 'c1', sourceVmid: SOURCE, vmid: COPY },
    })])

    // Then nothing more.
    const calls = pve.calls.length
    await pass()
    expect(pve.calls).toHaveLength(calls)
  })

  it('draws an administrator password Windows takes, and keeps it nowhere', async () => {
    const id = await at('wait_off')
    const { adminPassword } = m.startSysprep.mock.calls[0][1]
    expect(adminPassword.length).toBeGreaterThanOrEqual(20)
    for (const kind of [/[A-Z]/, /[a-z]/, /\d/, /[^A-Za-z0-9]/]) expect(adminPassword).toMatch(kind)
    const said = JSON.stringify([await row(id), audits(), pve.calls, copy().config, vi.mocked(console.error).mock.calls, vi.mocked(console.warn).mock.calls])
    expect(said).not.toContain(adminPassword)
  })

  it('never starts a copy that is not cut from its network, even when it is plugged back right before', async () => {
    const id = await at('copy')
    cloneEnds()
    await pass()
    const starts = () => pve.writes(COPY).filter(c => c.path.endsWith('/status/start')).length
    let looks = 0
    pve.before = ({ path }) => {
      // Between the look of the step and the one right before the start.
      if (path.startsWith('/cluster/resources') && ++looks === 2) copy().config.net0 = copy().config.net0.replace(',link_down=1', '')
    }
    await pass()
    expect(await row(id)).toMatchObject({ step: 'boot' })
    expect(starts()).toBe(0)
    await pass()
    expect(copy()).toMatchObject({ status: 'stopped', config: { net0: expect.stringContaining('link_down=1') } })
    await pass()
    expect(copy().status).toBe('running')
  })

  it('cuts a running copy that was plugged back before asking anything more of it', async () => {
    await at('boot')
    copy().config.net0 = copy().config.net0.replace(',link_down=1', '')
    await pass()
    expect(m.windowsState).not.toHaveBeenCalled()
    expect(copy().config.net0).toContain('link_down=1')
    await pass()
    expect(m.windowsState).toHaveBeenCalledTimes(1)
  })

  it('waits for the work the clone goes on with after its task, which rewrites the cards', async () => {
    const id = await at('copy')
    cloneEnds()
    const over = beginProvisioning('c1', String(COPY), ['ipam'])
    await pass()
    expect(copy().config.net0).not.toContain('link_down')
    over('ipam')
    await pass()
    expect(copy().config.net0).toContain('link_down=1')
    expect((await row(id))?.step).toBe('copy')
  })
})

describe('ProxCenter restarted', () => {
  it('during the copy, finds the task again', async () => {
    const id = await at('copy')
    restarted()
    await pass(40 * MIN)
    expect(await row(id)).toMatchObject({ step: 'copy' })
    cloneEnds()
    restarted()
    await pass()
    await pass()
    expect(await row(id)).toMatchObject({ step: 'boot' })
    expect(pve.writes(SOURCE)).toHaveLength(1)
  })

  it('at every pass, still knows what the cards were, and ends the build', async () => {
    const id = await at('copy')
    cloneEnds()
    for (let i = 0; i < 6; i++) {
      restarted()
      if ((await row(id))?.step === 'wait_off') copy().status = 'stopped'
      await pass()
    }
    for (let i = 0; i < 3; i++) { restarted(); await pass() }
    expect(await row(id)).toMatchObject({ step: 'done' })
    expect(copy().config.net0).not.toContain('link_down')
    expect(copy().config.net1).toContain('link_down=1')
  })

  it('or its answer lost, before the copy was recorded: the copy says it is ours', async () => {
    pve.after = ({ path }) => { if (path.endsWith('/clone')) throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } }) }
    const id = await begun()
    expect(await row(id)).toMatchObject({ step: 'copy', upid: null, vmid: COPY })
    await pass(20 * MIN)
    expect(await row(id)).toMatchObject({ step: 'copy' })
    cloneEnds()
    await pass()
    await pass()
    expect(await row(id)).toMatchObject({ step: 'boot' })
  })

  it('before Proxmox was asked for the copy: the build fails, after a while', async () => {
    pve.before = ({ path }) => { if (path.endsWith('/clone')) throw new Error('fetch failed') }
    const id = await begun()
    await pass()
    await pass()
    await pass()
    expect(await row(id)).toMatchObject({ step: 'copy' })
    await pass(5 * MIN)
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_copy_failed' })
  })

  it('while the conversion ran, or before it was recorded', async () => {
    const id = await at('convert')
    pve.slow.add('qmtemplate')
    await pass()
    expect(await row(id)).toMatchObject({ step: 'convert', upid: expect.stringContaining('qmtemplate') })
    restarted()
    await pass(20 * MIN)
    expect(await row(id)).toMatchObject({ step: 'convert' })
    pve.task('qmtemplate').end('OK')
    // The task was never recorded: every disk is a base one, that is enough.
    await prismaTest.vdiTemplateBuild.update({ where: { id }, data: { upid: null } })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'done' })
    expect(pve.writes(COPY).filter(c => c.path.endsWith('/template'))).toHaveLength(1)
  })
})

describe('the copy', () => {
  it('that fails ends the build, without the words of Proxmox', async () => {
    const id = await at('copy')
    cloneEnds("storage 'secret-of-others' is full")
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_copy_failed', errorDetail: null })
    expect(failures()).toEqual([expect.objectContaining({ action: 'vdi.template.build', errorMessage: 'build_copy_failed', details: expect.objectContaining({ phase: 'failed', step: 'copy' }) })])
    expect(JSON.stringify(failures())).not.toContain('secret-of-others')
  })

  it('whose task Proxmox does not know any more is told by the VM itself', async () => {
    const id = await at('copy')
    cloneEnds()
    pve.tasks.clear()
    await pass(3 * 24 * 60 * MIN); await pass()
    expect(await row(id)).toMatchObject({ step: 'boot' })
  })

  it('that ends with warnings is a copy', async () => {
    const id = await at('copy')
    cloneEnds('WARNINGS: 1')
    await pass(); await pass()
    expect(await row(id)).toMatchObject({ step: 'boot' })
  })
})

describe('one build at a time on a connection', () => {
  const second = async (connectionId = 'c1') => {
    const other = pve.add({ vmid: 101, config: { name: 'win-crm', ostype: 'win10', agent: '1', scsi0: 'local-lvm:vm-101-disk-0,size=40G', net0: NETS.net0 } })
    const id = await begun({ connectionId, sourceVmid: 101, name: 'crm-tpl' })
    cloneEnds()
    return { id, vmid: (await row(id))!.vmid!, other }
  }

  it('is past its copy, the others wait for it to end', async () => {
    const first = await at('boot')
    const { id, vmid } = await second()
    for (let i = 0; i < 4; i++) await pass()
    expect(await row(first)).toMatchObject({ step: 'wait_off' })
    expect(await row(id)).toMatchObject({ step: 'copy', error: null })
    expect(pve.vms.get(vmid)!.status).toBe('stopped')
    expect(pve.vms.get(vmid)!.config.net0).toContain('link_down=1')
    copy().status = 'stopped'
    for (let i = 0; i < 5; i++) await pass()
    expect(await row(first)).toMatchObject({ step: 'done' })
    expect(await row(id)).toMatchObject({ step: 'sysprep' })
  })

  it('not on another connection', async () => {
    await at('boot')
    const { id } = await second('c2')
    await pass(); await pass()
    expect(await row(id)).toMatchObject({ step: 'boot' })
  })

  it('two that are ready together go one after the other, the oldest first', async () => {
    const first = await at('copy')
    cloneEnds()
    tick(1000)
    const { id } = await second()
    await pass(); await pass(); await pass()
    expect([(await row(first))?.step, (await row(id))?.step]).toEqual(['sysprep', 'copy'])
  })
})

describe('boot', () => {
  it.each([
    [{ edition: 'CoreSingleLanguage' }, 'build_home_edition'],
    [{ domainJoined: true }, 'build_domain_joined'],
    [{ bitlocker: true }, 'build_bitlocker'],
    [{ edition: 'ServerStandard', build: 14393 }, 'build_unsupported_windows'],
    [{ build: 9600 }, 'build_unsupported_windows'],
  ])('refuses %j, stops the copy and keeps it', async (state, code) => {
    const id = await at('boot')
    m.windowsState.mockResolvedValue({ status: 'ready', edition: 'Professional', build: 26100, domainJoined: false, bitlocker: false, ...state })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: code, vmid: COPY })
    expect(copy().status).toBe('stopped')
    expect(m.startSysprep).not.toHaveBeenCalled()
  })

  it('refuses a guest that is not Windows', async () => {
    const id = await at('boot')
    m.windowsState.mockResolvedValue({ status: 'not_windows' })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_not_windows' })
  })

  it('gives Windows 15 min, and keeps what it said last', async () => {
    const id = await at('boot')
    m.windowsState.mockResolvedValueOnce({ status: 'pending', detail: 'agent_refused' })
    m.windowsState.mockResolvedValue({ status: 'pending' })
    for (let i = 0; i < 29; i++) await pass()
    expect(await row(id)).toMatchObject({ step: 'boot' })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_timeout', errorDetail: 'agent_refused' })
    expect(copy().status).toBe('stopped')
  })

  it('does not judge the time that went by without ProxCenter', async () => {
    const id = await at('boot')
    m.windowsState.mockResolvedValue({ status: 'pending' })
    for (let i = 0; i < 5; i++) await pass()
    await pass(40 * MIN)
    await pass()
    expect(await row(id)).toMatchObject({ step: 'boot' })
    m.windowsState.mockResolvedValue({ status: 'ready', edition: 'Professional', build: 26100, domainJoined: false, bitlocker: false })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'sysprep' })
  })

  it('fails after three starts that Proxmox refused', async () => {
    pve.before = ({ method, path }) => { if (method === 'POST' && path.endsWith('/status/start')) throw Object.assign(new Error('PVE 500: not enough memory'), { statusCode: 500 }) }
    const id = await at('boot')
    await pass()
    expect(await row(id)).toMatchObject({ step: 'boot' })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_boot_failed' })
  })
})

describe('sysprep', () => {
  it('whose answer was lost is looked at before it is asked for again', async () => {
    const id = await at('sysprep')
    m.startSysprep.mockResolvedValueOnce({ ok: false, detail: 'agent_silent' })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'sysprep', error: null })
    expect(m.sysprepFailure).not.toHaveBeenCalled()
    await pass()
    expect(m.sysprepFailure).toHaveBeenCalledTimes(1)
    expect(m.startSysprep).toHaveBeenCalledTimes(2)
    expect(await row(id)).toMatchObject({ step: 'wait_off' })
  })

  it('whose answer was lost, and that failed: the log says so, it is not started again', async () => {
    const id = await at('sysprep')
    m.startSysprep.mockResolvedValueOnce({ ok: false, detail: 'agent_silent' })
    await pass()
    m.sysprepFailure.mockResolvedValue('SYSPRP Package Contoso.App was installed for a user')
    await pass()
    expect(m.startSysprep).toHaveBeenCalledTimes(1)
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_sysprep_failed', errorDetail: 'SYSPRP Package Contoso.App was installed for a user' })
  })

  it('whose answer was lost, and that turned Windows off: goes on', async () => {
    const id = await at('sysprep')
    m.startSysprep.mockResolvedValueOnce({ ok: false, detail: 'agent_silent' })
    await pass()
    copy().status = 'stopped'
    await pass()
    expect(await row(id)).toMatchObject({ step: 'wait_off' })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'convert' })
    expect(m.startSysprep).toHaveBeenCalledTimes(1)
    expect(pve.writes(COPY).filter(c => c.path.endsWith('/status/start'))).toHaveLength(1)
  })

  it('is never a failure while the agent is silent, for 30 min', async () => {
    const id = await at('sysprep')
    m.startSysprep.mockResolvedValue({ ok: false, detail: 'agent_silent' })
    for (let i = 0; i < 59; i++) await pass()
    expect(await row(id)).toMatchObject({ step: 'sysprep' })
    await pass(); await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_sysprep_failed', errorDetail: null })
  })

  it('that Windows refuses to start fails with the reason', async () => {
    const id = await at('sysprep')
    m.startSysprep.mockResolvedValue({ ok: false, detail: 'locale: no_keyboard' })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_sysprep_failed', errorDetail: 'locale: no_keyboard' })
    expect(copy().status).toBe('stopped')
  })

  it('never asked for, on a copy someone stopped: not a template', async () => {
    const id = await at('sysprep')
    copy().status = 'stopped'
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_interrupted' })
    expect(m.startSysprep).not.toHaveBeenCalled()
  })
})

describe('wait_off', () => {
  it('fails at once when the log already holds an error', async () => {
    const id = await at('wait_off')
    m.sysprepFailure.mockResolvedValue('Error SYSPRP Failed to remove apps')
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_sysprep_failed', errorDetail: 'Error SYSPRP Failed to remove apps' })
    expect(copy().status).toBe('stopped')
    expect(failures()).toEqual([expect.objectContaining({ errorMessage: 'build_sysprep_failed', details: expect.objectContaining({ step: 'wait_off', detail: 'Error SYSPRP Failed to remove apps' }) })])
  })

  it('names a Windows that was sealed too many times', async () => {
    const id = await at('wait_off')
    m.sysprepFailure.mockResolvedValue('SYSPRP RunExternalDlls: SLReArmWindows failed, hr = 0xC004D307[gle=0x0]')
    await pass()
    expect(await row(id)).toMatchObject({ error: 'build_sysprep_limit' })
  })

  it('at 30 min, asks once more, then fails without a detail', async () => {
    const id = await at('wait_off')
    for (let i = 0; i < 59; i++) await pass()
    expect(await row(id)).toMatchObject({ step: 'wait_off' })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'wait_off' })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_sysprep_failed', errorDetail: null })
  })

  it('at 30 min, keeps the reason it gets by asking once more', async () => {
    const id = await at('wait_off')
    for (let i = 0; i < 60; i++) await pass()
    m.sysprepFailure.mockResolvedValue('late reason')
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_sysprep_failed', errorDetail: 'late reason' })
  })

  it('a copy that someone stopped before Sysprep had ended is never a template', async () => {
    const id = await at('wait_off')
    tick(MIN)
    pve.byHand('qmstop', COPY)
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_interrupted' })
    expect(copy().config).not.toHaveProperty('template')
  })
})

describe('convert', () => {
  it('a sealed copy that someone started is never a template', async () => {
    const id = await at('convert')
    pve.byHand('qmstart', COPY)
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_interrupted' })
    expect(copy().status).toBe('stopped')
    expect(copy().config).not.toHaveProperty('template')
  })

  it('a conversion whose task failed ends the build', async () => {
    const id = await at('convert')
    pve.slow.add('qmtemplate')
    await pass()
    pve.task('qmtemplate').end('lvcreate failed')
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_convert_failed', errorDetail: null })
  })

  it('a refused conversion is tried again, 5 min', async () => {
    const id = await at('convert')
    pve.before = ({ path }) => { if (path.endsWith('/template')) throw Object.assign(new Error('PVE 500'), { statusCode: 500 }) }
    for (let i = 0; i < 9; i++) await pass()
    expect(await row(id)).toMatchObject({ step: 'convert' })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_convert_failed' })
  })

  it('a copy whose cards nobody can tell any more is not converted', async () => {
    const id = await at('convert')
    copy().config.description = copy().config.description.replace(/^proxcenter-vdi-links.*$/m, '')
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_interrupted' })
    expect(copy().config).not.toHaveProperty('template')
  })
})

describe('the VM under the VMID', () => {
  const other = () => pve.add({ vmid: COPY, status: 'running', config: { name: 'payroll', net0: NETS.net0 } })

  it.each([['copy'], ['boot'], ['sysprep'], ['wait_off'], ['convert']] as const)('now another one, in %s: is never touched, and the build fails', async step => {
    const id = await at(step)
    if (step === 'copy') cloneEnds()
    other()
    const writes = pve.writes().length
    const asked = m.windowsState.mock.calls.length + m.startSysprep.mock.calls.length
    for (let i = 0; i < 70; i++) await pass()
    expect(pve.writes()).toHaveLength(writes)
    expect(m.windowsState.mock.calls.length + m.startSysprep.mock.calls.length).toBe(asked)
    expect(await row(id)).toMatchObject({ step: 'error', error: step === 'copy' ? 'build_copy_failed' : 'build_copy_missing' })
    expect(copy()).toMatchObject({ status: 'running', config: { name: 'payroll' } })
  })

  it.each([['boot'], ['wait_off'], ['convert']] as const)('with our name but without our mark, in %s, is not ours', async step => {
    await at(step)
    pve.add({ vmid: COPY, status: 'running', config: { name: 'win-tpl', net0: NETS.net0 } })
    const writes = pve.writes().length
    for (let i = 0; i < 5; i++) await pass()
    expect(pve.writes()).toHaveLength(writes)
  })

  it('changed hands between the look and the write: nothing is written', async () => {
    await at('copy')
    cloneEnds()
    await pass()
    // Read as ours by the step, then by the write itself: from there on it is another one.
    pve.after = ({ path }) => { if (/\/500\/config/.test(path)) other() }
    const writes = pve.writes().length
    await pass()
    expect(pve.writes()).toHaveLength(writes)
  })

  it('no answer is no proof: waits, touches nothing and fails nobody for two hours', async () => {
    const id = await at('wait_off')
    const writes = pve.writes().length
    pve.before = () => { throw new Error('connect ECONNREFUSED') }
    for (let i = 0; i < 110; i++) await pass(MIN)
    expect(await row(id)).toMatchObject({ step: 'wait_off' })
    pve.before = () => {}
    copy().status = 'stopped'
    await pass()
    expect(await row(id)).toMatchObject({ step: 'convert' })
    expect(pve.writes()).toHaveLength(writes)
  })

  it('hours without a pass are not hours without an answer', async () => {
    const id = await at('wait_off')
    await pass()
    pve.before = () => { throw new Error('connect ECONNREFUSED') }
    await pass(3 * 60 * MIN)
    await pass()
    expect(await row(id)).toMatchObject({ step: 'wait_off' })
  })

  it('unreachable for two hours: the build fails, and can still be deleted later', async () => {
    const id = await at('wait_off')
    pve.before = () => { throw new Error('connect ECONNREFUSED') }
    for (let i = 0; i < 125; i++) await pass(MIN)
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_unreachable' })
  })
})

describe('a build that is deleted', () => {
  const remove = (id: string) => prismaTest.vdiTemplateBuild.updateMany({ where: { id }, data: { step: 'deleting' } })

  it.each([['boot'], ['sysprep'], ['wait_off'], ['convert']] as const)('in %s: its copy is stopped, destroyed, and the row goes', async step => {
    const id = await at(step)
    await remove(id)
    await pass()
    expect(pve.vms.has(COPY)).toBe(false)
    const [stop, destroy] = pve.writes(COPY).slice(-2)
    expect([stop.path, destroy.method]).toEqual([`/nodes/pve1/qemu/${COPY}/status/stop`, 'DELETE'])
    expect(await row(id)).toBeNull()
    expect(audits().at(-1)).toMatchObject({ action: 'vdi.template.build_delete', resourceId: id, details: { vmGone: false, vmid: COPY } })
  })

  it('during the copy: the task is stopped, and no VM is left', async () => {
    const id = await at('copy')
    await remove(id)
    await pass()
    expect(pve.writes().at(-1)).toMatchObject({ method: 'DELETE', path: expect.stringContaining('/tasks/') })
    await pass()
    expect(pve.vms.has(COPY)).toBe(false)
    expect(await row(id)).toBeNull()
  })

  it('as the copy ended: the finished copy is destroyed, protected or not', async () => {
    const id = await at('copy')
    cloneEnds()
    await remove(id)
    expect(copy().config.protection).toBe(1)
    await pass()
    expect(pve.vms.has(COPY)).toBe(false)
  })

  it('during a copy nobody recorded: waits for what the VM is', async () => {
    pve.after = ({ path }) => { if (path.endsWith('/clone')) throw new Error('fetch failed') }
    const id = await begun()
    pve.after = () => {}
    await remove(id)
    await pass(20 * MIN)
    expect(await row(id)).toMatchObject({ step: 'deleting' })
    cloneEnds()
    await pass()
    expect(pve.vms.has(COPY)).toBe(false)
  })

  it('before the copy showed up: not forgotten at once', async () => {
    pve.before = ({ path }) => { if (path.endsWith('/clone')) throw new Error('fetch failed') }
    const id = await begun()
    await remove(id)
    await pass()
    expect(await row(id)).toMatchObject({ step: 'deleting' })
    await pass(5 * MIN)
    expect(await row(id)).toBeNull()
  })

  it('whose VMID belongs to another VM: only the row goes', async () => {
    const id = await at('boot')
    pve.add({ vmid: COPY, status: 'running', config: { name: 'win-tpl', description: 'mine' } })
    const writes = pve.writes().length
    await remove(id)
    await pass()
    expect(pve.writes()).toHaveLength(writes)
    expect(copy().status).toBe('running')
    expect(await row(id)).toBeNull()
  })

  it('while Proxmox does not answer: waits, and says when it refuses', async () => {
    const id = await at('boot')
    await remove(id)
    pve.before = () => { throw new Error('connect ECONNREFUSED') }
    await pass()
    expect(await row(id)).toMatchObject({ step: 'deleting', error: null })
    pve.before = ({ method, path }) => { if (method === 'DELETE' && path.includes('/qemu/')) throw Object.assign(new Error('PVE 500: storage is busy'), { statusCode: 500 }) }
    await pass()
    expect(await row(id)).toMatchObject({ step: 'deleting', error: 'destroy_failed' })
    pve.before = () => {}
    await pass()
    expect(await row(id)).toBeNull()
  })

  it.each([['start', 'copy'], ['template', 'convert']] as const)('while the reconciler is about to write its %s: wins, and leaves nothing', async (write, step) => {
    const id = await at(step)
    if (step === 'copy') { cloneEnds(); await pass() }
    let looks = 0
    // Deleted between the look of the step and the one right before the write.
    pve.before = ({ path }) => { if (path.startsWith('/cluster/resources') && ++looks === 2) void remove(id).then(() => {}) }
    pve.after = async ({ path }) => { if (path.startsWith('/cluster/resources') && looks === 2) await remove(id) }
    await pass()
    expect(pve.writes(COPY).some(c => c.path.endsWith(write === 'start' ? '/status/start' : '/template'))).toBe(false)
    pve.before = () => {}
    pve.after = () => {}
    await pass()
    expect(pve.vms.has(COPY)).toBe(false)
    expect(await row(id)).toBeNull()
  })

  it('as Proxmox starts the copy: its start is not recorded over the deletion', async () => {
    const id = await at('copy')
    cloneEnds()
    await pass()
    pve.after = async ({ path }) => { if (path.endsWith('/status/start')) await remove(id) }
    await pass()
    expect(await row(id)).toMatchObject({ step: 'deleting' })
    await pass()
    expect(pve.vms.has(COPY)).toBe(false)
  })
})

describe('what the build hangs on is gone', () => {
  it('its connection: fails cleanly, then its row can go', async () => {
    const id = await at('boot')
    await prismaTest.vdiTemplateBuild.update({ where: { id }, data: { connectionId: 'gone' } })
    const calls = pve.calls.length
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_connection_gone' })
    await prismaTest.vdiTemplateBuild.update({ where: { id }, data: { step: 'deleting' } })
    await pass()
    expect(await row(id)).toBeNull()
    expect(pve.calls).toHaveLength(calls)
  })

  it('its vDC: the copy is stopped, and can still be destroyed', async () => {
    const id = await at('boot')
    await prismaTest.vdiTemplateBuild.update({ where: { id }, data: { vdcId: 'gone' } })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_vdc_gone' })
    expect(copy().status).toBe('stopped')
    await prismaTest.vdiTemplateBuild.update({ where: { id }, data: { step: 'deleting' } })
    await pass()
    expect(pve.vms.has(COPY)).toBe(false)
  })
})

describe('the pass', () => {
  it('goes on without a guest slower than it waits, and takes its answer later', async () => {
    const id = await at('boot')
    let answer = (_: unknown) => {}
    m.windowsState.mockReset().mockImplementation(() => new Promise(resolve => { answer = resolve }))
    const cut = async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      try {
        let done = false
        const p = pass().then(() => { done = true })
        while (!done) { await new Promise(r => setImmediate(r)); await vi.advanceTimersByTimeAsync(100) }
        return await p
      } finally { vi.useRealTimers() }
    }
    await cut()
    await cut()
    expect(m.windowsState).toHaveBeenCalledTimes(1)
    answer({ status: 'ready', edition: 'Professional', build: 26100, domainJoined: false, bitlocker: false })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'sysprep' })
  })

  it('writes nothing once the lease is lost', async () => {
    const id = await at('copy')
    cloneEnds()
    let n = 0
    // Held at the start of the pass and for the answers, lost at the write.
    deps.acquireLease = vi.fn(async () => ++n <= 2)
    const writes = pve.writes().length
    await pass()
    expect(pve.writes()).toHaveLength(writes)
    expect(await row(id)).toMatchObject({ step: 'copy' })
  })

  it('a build that cannot be handled stops neither the others nor the pass', async () => {
    const id = await at('boot')
    await prismaTest.vdiTemplateBuild.create({ data: { id: 'odd', tenantId: 'default', connectionId: 'c1', sourceVmid: 1, sourceNode: 'x', node: 'x', name: 'odd', step: 'unknown', stepAt: NOW, createdBy: 'admin', createdAt: new Date(0) } })
    expect(await pass()).toMatchObject({ leader: true })
    expect(await row(id)).toMatchObject({ step: 'sysprep' })
  })
})

describe('startBuild', () => {
  const refusal = async (input: Record<string, unknown> = {}, user = ADMIN) => {
    const r = await startBuild(user, { ...INPUT, ...input }, () => clock)
    if (r.ok === true) throw new Error('not refused')
    return r
  }
  const nothingDone = async () => {
    expect(pve.writes()).toEqual([])
    expect(await prismaTest.vdiTemplateBuild.count()).toBe(0)
  }
  /** The source in another state for this test: `before` follows, so that the build itself still may not change it. */
  const withSource = (change: () => void) => { change(); before = JSON.stringify(source) }

  it.each([
    ['running', () => { source.status = 'running' }, 'source_running', 409],
    ['a container', () => { source.type = 'lxc' }, 'source_not_qemu', 400],
    ['without the agent', () => { source.config.agent = '0' }, 'source_no_agent', 400],
    ['a template', () => { source.config.template = 1 }, 'source_is_template', 400],
    ['Linux', () => { source.config.ostype = 'l26' }, 'source_not_windows', 400],
    ['on thick LVM', () => { source.config.scsi0 = 'thick:vm-100-disk-0,size=60G' }, 'storage_no_template', 400],
  ])('refuses a source that is %s', async (_what, change, code, status) => {
    withSource(change)
    expect(await refusal()).toMatchObject({ code, status })
    await nothingDone()
  })

  it.each([
    [{ sourceVmid: 999 }, 'not_found'],
    [{ sourceNode: 'pve2' }, 'not_found'],
    [{ connectionId: 'nope' }, 'not_found'],
    [{ vdcId: 'v1' }, 'not_found'],
    [{ name: 'WIN-office' }, 'name_taken'],
    [{ storage: 'thick' }, 'storage_no_template'],
    [{ storage: 'isos' }, 'storage_not_allowed'],
    [{ storage: 'nope' }, 'storage_not_allowed'],
  ])('refuses %j: %s', async (input, code) => {
    expect((await refusal(input)).code).toBe(code)
    await nothingDone()
  })

  it('refuses a source started since, right before the clone', async () => {
    let asked = 0
    pve.before = ({ path }) => { if (path === `/nodes/pve1/qemu/${SOURCE}/status/current` && ++asked === 2) source.status = 'running' }
    expect(await refusal()).toMatchObject({ code: 'source_running', status: 409 })
    expect(asked).toBe(2)
    await nothingDone()
    source.status = 'stopped'
  })

  it('a clone that Proxmox refuses leaves nothing behind, and its words stay in the log', async () => {
    pve.before = ({ path }) => { if (path.endsWith('/clone')) throw Object.assign(new Error("PVE 500: storage 'secret' is not online"), { statusCode: 500 }) }
    const r = await refusal()
    expect(r).toMatchObject({ code: 'clone_refused', status: 502 })
    expect(JSON.stringify(r)).not.toContain('secret')
    expect(await prismaTest.vdiTemplateBuild.count()).toBe(0)
  })

  it('takes another VMID when someone took the first meanwhile', async () => {
    pve.before = ({ path }) => { if (path.endsWith('/clone') && !pve.vms.has(COPY)) pve.add({ vmid: COPY, config: { name: 'quick' } }) }
    const id = await begun()
    expect((await row(id))?.vmid).toBe(COPY + 1)
    expect(copy().config.name).toBe('quick')
  })

  it('does not take the VMID or the name of another build, nor its copy as a source', async () => {
    await at('copy')
    pve.vms.delete(COPY)
    expect((await refusal()).code).toBe('name_taken')
    const id = await begun({ name: 'other-tpl' })
    expect((await row(id))?.vmid).toBe(COPY + 1)
    cloneEnds()
    expect((await refusal({ name: 'third', sourceVmid: COPY + 1 })).code).toBe('source_is_template')
  })

  it('copies to the storage it is given', async () => {
    await begun({ storage: 'local-lvm' })
    expect(pve.writes()[0].params).toMatchObject({ storage: 'local-lvm', full: '1' })
  })

  it('a build deleted and forgotten while Proxmox was taking the copy comes back, to be destroyed', async () => {
    pve.after = async ({ path }) => { if (path.endsWith('/clone')) await prismaTest.vdiTemplateBuild.deleteMany({}) }
    const id = await begun()
    expect(await row(id)).toMatchObject({ step: 'deleting', vmid: COPY, upid: expect.stringContaining('qmclone') })
  })

  it('the copy is ours by its name and its mark', async () => {
    const id = await begun()
    expect(isBuildCopy(copy().config, { id, name: 'win-tpl' })).toBe(false)
    cloneEnds()
    expect(isBuildCopy(copy().config, { id, name: 'win-tpl' })).toBe(true)
  })
})
