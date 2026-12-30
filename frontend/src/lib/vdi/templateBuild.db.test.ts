/**
 * roadmap#285: a template built from a VM, Windows or Linux. The rows, the
 * reconciler, its real Proxmox calls and the clone core are the real ones;
 * Proxmox itself is __tests__/fakePve.ts and the guests are a set of fakes.
 *
 * After every test, whatever happened in it: the source VM is as it was, no call
 * but reads and the clone ever named its VMID, and no guest was asked what is
 * for another system than the one Proxmox declares.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema, truncate } from '@/__tests__/setup/prisma-test'
import { makeBuild } from '@/__tests__/setup/vdi-build'

const m = vi.hoisted(() => ({
  pve: null as any,
  apiToken: '',
  /** Every question to a guest: the system it is for, and the one Proxmox declares the VM it went to. */
  asked: [] as Array<{ system: 'windows' | 'linux'; vmid: number; declared: string }>,
  guestOs: vi.fn<(...a: any[]) => Promise<any>>(),
  linuxSource: vi.fn<(...a: any[]) => Promise<any>>(),
  startLinuxSeal: vi.fn<(...a: any[]) => Promise<any>>(),
  linuxSealState: vi.fn<(...a: any[]) => Promise<any>>(),
  windowsState: vi.fn<(...a: any[]) => Promise<any>>(),
  startSysprep: vi.fn<(...a: any[]) => Promise<any>>(),
  sysprepState: vi.fn<(...a: any[]) => Promise<any>>(),
  refreshCachedGuests: vi.fn(async () => {}),
}))
const noted = vi.hoisted(() => (system: 'windows' | 'linux', fn: (...a: any[]) => Promise<any>) => (target: { vmid: number }, ...rest: unknown[]) => {
  m.asked.push({ system, vmid: target.vmid, declared: String(m.pve.vms.get(target.vmid)?.config.ostype) })
  return fn(target, ...rest)
})
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/proxmox/client', async (io) => ({ ...(await io<typeof import('@/lib/proxmox/client')>()), pveFetch: (...a: [unknown, string, any]) => m.pve.fetch(...a) }))
vi.mock('@/lib/connections/getConnection', async (io) => ({ ...(await io<typeof import('@/lib/connections/getConnection')>()), getConnectionById: async (id: string) => ({ id, apiToken: m.apiToken }) }))
vi.mock('@/lib/cache/guestSetRefresh', () => ({ refreshCachedGuests: m.refreshCachedGuests }))
vi.mock('./windowsGuest', async (io) => ({
  ...(await io<typeof import('./windowsGuest')>()),
  windowsState: noted('windows', m.windowsState), startSysprep: noted('windows', m.startSysprep), sysprepState: noted('windows', m.sysprepState),
}))
vi.mock('./linuxGuest', async (io) => ({
  ...(await io<typeof import('./linuxGuest')>()),
  guestOs: noted('linux', m.guestOs), linuxSource: noted('linux', m.linuxSource), startLinuxSeal: noted('linux', m.startLinuxSeal), linuxSealState: noted('linux', m.linuxSealState),
}))

const { FakePve, KILLED, OURS } = await import('./__tests__/fakePve')
const { runVdiPass, newReconcilerMemory } = await import('./reconciler')
const { defaultVdiDeps } = await import('./reconcilerRuntime')
const { startBuild } = await import('./templateBuildStart')
const { isBuildCopy } = await import('./templateBuildCopy')
const { START_LINUX_SEAL_SCRIPT } = await import('./linuxSealScripts')
const { beginProvisioning, resetGuestProvisioning } = await import('@/lib/vdc/guestProvisioning')

type Deps = Parameters<typeof runVdiPass>[0]
type ByHand = import('./__tests__/fakePve').ByHand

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
const sealed = () => { m.sysprepState.mockResolvedValue({ status: 'sealed' }) }
/** The writes of this kind the copy got: `/status/start`, `/template`... */
const sent = (path: string) => pve.writes(COPY).filter(c => c.path.endsWith(path)).length
const refuses = (path: string) => { pve.before = c => { if (c.method !== 'GET' && c.path.endsWith(path)) throw Object.assign(new Error('PVE 500: no'), { statusCode: 500 }) } }
const audits = () => vi.mocked(deps.audit).mock.calls.map(c => c[0])
const failures = () => audits().filter(a => a.status === 'failure')

async function begun(input: Record<string, unknown> = {}) {
  const r = await startBuild(ADMIN, { ...INPUT, ...input }, () => clock)
  if (r.ok === false) throw new Error(`refused: ${r.code}`)
  return r.build.id
}
/** A build taken to `step` by the passes themselves. */
async function at(step: 'copy' | 'boot' | 'sysprep' | 'wait_off' | 'stop' | 'convert', input: Record<string, unknown> = {}) {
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
  sealed()
  await pass()
  if (step === 'stop') return id
  await pass()
  await pass()
  return id
}

beforeEach(async () => {
  await truncate(['vdi_sessions', 'vdi_entitlements', 'vdi_desktops', 'vdi_pools', 'vdi_users', 'vdi_realms', 'vdi_template_builds', 'vdi_templates'])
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
  m.sysprepState.mockReset().mockResolvedValue({ status: 'pending' })
  m.asked.length = 0
  m.apiToken = `${OURS}=0b5e-secret`
  m.guestOs.mockReset().mockResolvedValue({ status: 'ok', type: 'linux' })
  m.linuxSource.mockReset().mockResolvedValue({ status: 'ready' })
  m.startLinuxSeal.mockReset().mockResolvedValue({ ok: true })
  m.linuxSealState.mockReset().mockResolvedValue({ status: 'pending', detail: 'not_started' })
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
  // Nothing was ever asked of its system either, nor of a copy what is for the other system.
  for (const { system, vmid, declared } of m.asked) {
    expect(vmid).not.toBe(SOURCE)
    expect(declared).toMatch(system === 'linux' ? /^l2/ : /^w/)
  }
})

// The other files count the connections, and the passes of the reconciler find the builds.
afterAll(async () => {
  await truncate(['vdi_template_builds', 'vdi_templates'])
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

    sealed()
    await pass()
    // Written down before anything is done about it.
    expect(await row(id)).toMatchObject({ step: 'stop', stepAt: clock })
    expect(copy().status).toBe('running')
    await pass()
    // By Windows itself: Proxmox is never told to force it off.
    expect(pve.writes(COPY).filter(c => c.path.endsWith('/status/shutdown')).map(c => c.params)).toEqual([{ timeout: '300' }])
    expect(await row(id)).toMatchObject({ step: 'stop', upid: expect.stringContaining(':qmshutdown:500:') })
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
    let looks = 0
    pve.before = ({ path }) => {
      // Between the look of the step and the one right before the start.
      if (path.startsWith('/cluster/resources') && ++looks === 2) copy().config.net0 = copy().config.net0.replace(',link_down=1', '')
    }
    await pass()
    expect(await row(id)).toMatchObject({ step: 'boot' })
    expect(sent('/status/start')).toBe(0)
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
    sealed()
    for (let i = 0; i < 9; i++) { restarted(); await pass() }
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
    // The task was never recorded: the row still has the one of its shutdown.
    const shutdown = [...pve.tasks.keys()].find(upid => upid.includes(':qmshutdown:'))!
    await prismaTest.vdiTemplateBuild.update({ where: { id }, data: { upid: shutdown } })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'done' })
    expect(sent('/template')).toBe(1)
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

  it('still locked by a clone that runs, whose task nobody recorded: waited for, name and mark or not', async () => {
    for (const firstDisk of [true, false]) {
      await truncate(['vdi_template_builds', 'vdi_templates'])
      pve.vms.delete(COPY)
      pve.firstDisk = firstDisk
      pve.after = ({ path }) => { if (path.endsWith('/clone')) throw new Error('fetch failed') }
      const id = await begun()
      pve.after = () => {}
      for (let i = 0; i < 5; i++) await pass(60 * MIN)
      expect(await row(id)).toMatchObject({ step: 'copy', upid: null, error: null })
      cloneEnds()
      await pass()
      expect(copy().config.net0).toContain('link_down=1')
    }
  })

  it.each([[true, true], [true, false], [false, true], [false, false]])('left locked by a clone that was killed (recorded: %s, first disk copied: %s): the build ends and says so', async (recorded, firstDisk) => {
    pve.firstDisk = firstDisk
    if (!recorded) pve.after = ({ path }) => { if (path.endsWith('/clone')) throw new Error('fetch failed') }
    const id = await begun()
    pve.after = () => {}
    cloneEnds(KILLED)
    // Proxmox forgot the task as well: nothing but the lock is left.
    pve.tasks.clear()
    const writes = pve.writes().length
    await pass(6 * MIN)
    expect(await row(id)).toMatchObject({ step: 'copy' })
    await pass(); await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_locked_copy' })
    expect(pve.writes()).toHaveLength(writes)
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
    sealed()
    for (let i = 0; i < 7; i++) await pass()
    expect(await row(first)).toMatchObject({ step: 'done' })
    expect(await row(id)).toMatchObject({ step: 'sysprep' })
  })

  it('a copy that cannot be stopped is tried again until it is off, and keeps its turn', async () => {
    const first = await at('wait_off')
    const { id } = await second()
    m.sysprepState.mockResolvedValue({ status: 'failed', detail: 'why' })
    refuses('/status/stop')
    await pass()
    // What it failed on is known at once, and does not depend on what Windows says next.
    expect(await row(first)).toMatchObject({ step: 'wait_off', error: 'build_sysprep_failed', errorDetail: 'why' })
    sealed()
    restarted()
    for (let i = 0; i < 4; i++) await pass()
    expect(await row(first)).toMatchObject({ step: 'wait_off', error: 'build_sysprep_failed' })
    expect(copy().status).toBe('running')
    expect(await row(id)).toMatchObject({ step: 'copy' })
    expect(failures()).toEqual([])
    pve.before = () => {}
    await pass()
    expect(copy().status).toBe('stopped')
    expect(await row(first)).toMatchObject({ step: 'error', error: 'build_sysprep_failed', errorDetail: 'why' })
    expect(failures()).toEqual([expect.objectContaining({ errorMessage: 'build_sysprep_failed', details: expect.objectContaining({ step: 'wait_off', detail: 'why' }) })])
    await pass()
    expect(await row(id)).toMatchObject({ step: 'boot' })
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

  it.each([
    ['Professional', 'windows'],
    ['ServerStandard', 'windows_server'],
    ['<b>Server</b>', 'windows'],
  ])('keeps the type of a copy of %s, in a word of ours', async (edition, system) => {
    const id = await at('boot')
    expect((await row(id))?.system).toBeNull()
    m.windowsState.mockResolvedValue({ status: 'ready', edition, build: 26100, domainJoined: false, bitlocker: false })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'sysprep', system })
  })

  it('keeps the type of the one it refuses', async () => {
    const id = await at('boot')
    m.windowsState.mockResolvedValue({ status: 'ready', edition: 'ServerStandard', build: 26100, domainJoined: true, bitlocker: false })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_domain_joined', system: 'windows_server' })
  })

  it('refuses a guest that is not Windows', async () => {
    const id = await at('boot')
    m.windowsState.mockResolvedValue({ status: 'not_windows' })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_not_windows', system: null })
    expect(copy().status).toBe('stopped')
    expect(m.startSysprep).not.toHaveBeenCalled()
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
    await pass()
    expect(m.sysprepState).toHaveBeenCalledTimes(2)
    expect(m.startSysprep).toHaveBeenCalledTimes(2)
    expect(await row(id)).toMatchObject({ step: 'wait_off' })
  })

  it.each([
    ['failed', { status: 'failed', detail: 'why' }, { step: 'error', error: 'build_sysprep_failed', errorDetail: 'why' }],
    ['sealed Windows', { status: 'sealed' }, { step: 'wait_off', error: null }],
  ])('that %s while ProxCenter was started again is not started twice', async (_what, state, then) => {
    const id = await at('sysprep')
    m.startSysprep.mockResolvedValueOnce({ ok: false, detail: 'agent_silent' })
    await pass()
    restarted()
    m.sysprepState.mockResolvedValue(state)
    await pass()
    expect(m.startSysprep).toHaveBeenCalledTimes(1)
    expect(await row(id)).toMatchObject(then)
  })

  it('whose answer was lost, and that failed: its reason is kept, it is not started again', async () => {
    const id = await at('sysprep')
    m.startSysprep.mockResolvedValueOnce({ ok: false, detail: 'agent_silent' })
    await pass()
    m.sysprepState.mockResolvedValue({ status: 'failed', detail: 'SYSPRP Package Contoso.App was installed for a user' })
    await pass()
    expect(m.startSysprep).toHaveBeenCalledTimes(1)
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_sysprep_failed', errorDetail: 'SYSPRP Package Contoso.App was installed for a user' })
  })

  it('is never a failure while the agent is silent, for 30 min', async () => {
    const id = await at('sysprep')
    m.startSysprep.mockResolvedValue({ ok: false, detail: 'agent_silent' })
    for (let i = 0; i < 59; i++) await pass()
    expect(await row(id)).toMatchObject({ step: 'sysprep' })
    await pass(); await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_sysprep_timeout', errorDetail: null })
  })

  it('that Windows refuses to start fails with the reason', async () => {
    const id = await at('sysprep')
    m.startSysprep.mockResolvedValue({ ok: false, detail: 'locale: no_keyboard' })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_sysprep_failed', errorDetail: 'locale: no_keyboard' })
    expect(copy().status).toBe('stopped')
  })

})

describe('a copy found off before Windows said it is sealed', () => {
  const off = {
    'its node crashed': () => pve.crash(COPY),
    'its node crashed while ProxCenter was started again': () => { restarted(); pve.crash(COPY) },
    'someone stopped it': () => { tick(MIN); pve.byHand('qmstop', COPY) },
  }

  it.each((['sysprep', 'wait_off'] as const).flatMap(step => Object.keys(off).map(how => [how, step] as const)))('%s, in %s: never a template, never started again', async (how, step) => {
    const id = await at(step)
    // Too late: only a Windows that runs can say so.
    sealed()
    off[how as keyof typeof off]()
    for (let i = 0; i < 8; i++) await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_stopped', vmid: COPY })
    expect([sent('/status/start'), sent('/template')]).toEqual([1, 0])
    expect(copy().config).not.toHaveProperty('template')
  })

  it('after an answer to its start that was lost: the same', async () => {
    const id = await at('sysprep')
    m.startSysprep.mockResolvedValueOnce({ ok: false, detail: 'agent_silent' })
    await pass()
    pve.crash(COPY)
    for (let i = 0; i < 4; i++) await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_stopped' })
    expect(sent('/template')).toBe(0)
  })
})

describe('wait_off', () => {
  it('fails at once when the log already holds an error', async () => {
    const id = await at('wait_off')
    m.sysprepState.mockResolvedValue({ status: 'failed', detail: 'Error SYSPRP Failed to remove apps' })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_sysprep_failed', errorDetail: 'Error SYSPRP Failed to remove apps' })
    expect(copy().status).toBe('stopped')
    expect(failures()).toEqual([expect.objectContaining({ errorMessage: 'build_sysprep_failed', details: expect.objectContaining({ step: 'wait_off', detail: 'Error SYSPRP Failed to remove apps' }) })])
  })

  it('names a Windows that was sealed too many times', async () => {
    const id = await at('wait_off')
    m.sysprepState.mockResolvedValue({ status: 'failed', detail: 'SYSPRP RunExternalDlls: SLReArmWindows failed, hr = 0xC004D307[gle=0x0]' })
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
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_sysprep_timeout', errorDetail: null })
  })

  it('at 30 min, keeps the reason it gets by asking once more', async () => {
    const id = await at('wait_off')
    for (let i = 0; i < 60; i++) await pass()
    m.sysprepState.mockResolvedValue({ status: 'failed', detail: 'late reason' })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_sysprep_failed', errorDetail: 'late reason' })
  })

  it('at 30 min, still at work: fails with what it said last', async () => {
    const id = await at('wait_off')
    m.sysprepState.mockResolvedValue({ status: 'pending', detail: 'agent_refused' })
    for (let i = 0; i < 61; i++) await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_sysprep_timeout', errorDetail: 'agent_refused' })
  })

  it('sealed while ProxCenter was away for hours: goes on', async () => {
    const id = await at('wait_off')
    sealed()
    restarted()
    await pass(5 * 60 * MIN)
    expect(await row(id)).toMatchObject({ step: 'stop' })
  })
})

describe('stop', () => {
  /** The copy was asked to shut down, and Proxmox is at it. */
  const goingDown = async () => {
    const id = await at('stop')
    pve.slow.add('qmshutdown')
    await pass()
    return id
  }
  const neverMade = async (id: string, error: string) => {
    for (let i = 0; i < 4; i++) await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error })
    expect(sent('/template')).toBe(0)
    expect(copy().status).toBe('stopped')
  }

  it('is asked for once, and waited for as long as Proxmox works on it', async () => {
    const id = await goingDown()
    for (let i = 0; i < 4; i++) { restarted(); await pass(10 * MIN) }
    expect(await row(id)).toMatchObject({ step: 'stop' })
    expect(sent('/status/shutdown')).toBe(1)
    pve.task('qmshutdown').end('OK')
    await pass()
    expect(await row(id)).toMatchObject({ step: 'convert' })
  })

  it.each([
    ['its node crashed', () => pve.crash(COPY)],
    ['someone stopped it', () => pve.byHand('qmstop', COPY)],
    ['someone else shut it down', () => pve.byHand('qmshutdown', COPY)],
  ])('a sealed copy that is off without our shutdown is never a template: %s', async (_how, off) => {
    const id = await at('stop')
    off()
    await neverMade(id, 'build_stopped')
  })

  it.each([['VM quit/powerdown failed - got timeout'], [KILLED]])('nor is one that went off while its shutdown failed: %s', async exit => {
    const id = await goingDown()
    pve.task('qmshutdown').end(exit)
    pve.crash(COPY)
    await neverMade(id, 'build_stop_failed')
  })

  it('nor is one whose shutdown nobody knows of any more', async () => {
    const id = await goingDown()
    pve.task('qmshutdown').end('OK')
    pve.tasks.clear()
    await neverMade(id, 'build_stopped')
  })

  it('a shutdown that fails is asked for again, and the copy it ends is a template', async () => {
    const id = await goingDown()
    pve.task('qmshutdown').end('VM quit/powerdown failed - got timeout')
    await pass()
    expect(sent('/status/shutdown')).toBe(2)
    pve.task('qmshutdown').end('OK')
    await pass(); await pass(); await pass()
    expect(await row(id)).toMatchObject({ step: 'done' })
  })

  it('three times at most: then the copy is stopped, and is no template', async () => {
    const id = await goingDown()
    for (let i = 0; i < 3; i++) {
      expect(await row(id)).toMatchObject({ step: 'stop', error: null })
      pve.task('qmshutdown').end('VM quit/powerdown failed - got timeout')
      await pass(5 * MIN)
    }
    expect(sent('/status/shutdown')).toBe(3)
    await neverMade(id, 'build_stop_failed')
  })

  it('refused by Proxmox: the same', async () => {
    const id = await at('stop')
    refuses('/status/shutdown')
    for (let i = 0; i < 3; i++) await pass()
    expect(await row(id)).toMatchObject({ step: 'stop', error: null })
    await neverMade(id, 'build_stop_failed')
    expect(sent('/status/shutdown')).toBe(3)
  })

  it('refused for ever, with a ProxCenter that is started again each time: 20 min', async () => {
    const id = await at('stop')
    refuses('/status/shutdown')
    for (let i = 0; i < 13; i++) { if (i % 3 === 0) restarted(); await pass(100_000) }
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_stop_failed' })
  })

  describe('whose answer was lost', () => {
    const lost = async (arrives: boolean) => {
      const id = await at('stop')
      pve.slow.add('qmshutdown')
      const drop = ({ path }: { path: string }) => { if (path.endsWith('/status/shutdown')) throw new Error('read ECONNRESET') }
      if (arrives) pve.after = drop
      else pve.before = drop
      // As the real queue does with a connection that dropped.
      deps.queue = { retries: 3, backoffMs: [0] }
      await pass()
      pve.after = () => {}
      pve.before = () => {}
      expect(sent('/status/shutdown')).toBe(1)
      return id
    }

    it.each([[false], [true]])('is found again by its task (ProxCenter started again: %s)', async again => {
      const id = await lost(true)
      if (again) restarted()
      await pass()
      expect(await row(id)).toMatchObject({ step: 'stop', upid: expect.stringContaining(':qmshutdown:') })
      pve.task('qmshutdown').end('OK')
      await pass()
      expect(await row(id)).toMatchObject({ step: 'convert' })
      expect(sent('/status/shutdown')).toBe(1)
    })

    it('and that Proxmox never got is asked for again', async () => {
      const id = await lost(false)
      await pass()
      expect(sent('/status/shutdown')).toBe(2)
      pve.task('qmshutdown').end('OK')
      await pass()
      expect(await row(id)).toMatchObject({ step: 'convert' })
    })

    it('and that Proxmox never got, on a copy that crashed: no template, whatever a VM that had this VMID did', async () => {
      const id = await lost(false)
      pve.now = () => new Date(NOW.getTime() - 24 * 60 * MIN)
      pve.slow.delete('qmshutdown')
      pve.byHand('qmshutdown', COPY)
      pve.now = () => clock
      await neverMade(id, 'build_stopped')
    })
  })

  describe.each(['win11', 'l26'])('of %s, whose answer was lost with ProxCenter', ostype => {
    /** Asked to shut down, and nobody knows how that went. `arrives`: it did. */
    const lost = async (arrives = true) => {
      source.config.ostype = ostype
      before = JSON.stringify(source)
      const id = await at('stop')
      if (ostype === 'l26') { sealedLinux(); await pass() }
      expect(await row(id)).toMatchObject({ step: 'stop', upid: null })
      const drop = ({ path }: { path: string }) => { if (path.endsWith('/status/shutdown')) throw new Error('read ECONNRESET') }
      if (arrives) pve.after = drop
      else pve.before = drop
      await pass()
      pve.after = () => {}
      pve.before = () => {}
      expect(copy().status).toBe(arrives ? 'stopped' : 'running')
      restarted()
      return id
    }
    const sealedLinux = () => m.linuxSealState.mockResolvedValue({ status: 'sealed' })
    const byHand = (...types: Array<'qmstart' | 'qmreset' | 'qmshutdown' | 'qmrestore'>) => { for (const type of types) { tick(MIN); pve.byHand(type, COPY) } }

    it('and that was ours: goes on to the template', async () => {
      const id = await lost()
      // Kept instead: the start whose seal was proven.
      expect(await row(id)).toMatchObject({ step: 'stop', upid: expect.stringContaining(':qmstart:500:') })
      for (let i = 0; i < 4; i++) { restarted(); await pass() }
      expect(await row(id)).toMatchObject({ step: 'done' })
      expect([sent('/status/shutdown'), sent('/template')]).toEqual([1, 1])
    })

    it.each([
      ['started, then shut down by hand', true, ['qmstart', 'qmshutdown']],
      ['reset, then shut down by hand', false, ['qmreset', 'qmshutdown']],
      ['started by hand', true, ['qmstart']],
      ['restored from a backup of before its seal', true, ['qmrestore']],
      ['restored, then started and shut down', true, ['qmrestore', 'qmstart', 'qmshutdown']],
    ] as const)('then %s: never a template', async (_what, arrives, types) => {
      const id = await lost(arrives)
      byHand(...types)
      await neverMade(id, 'build_interrupted')
      expect(sent('/status/shutdown')).toBe(1)
    })

    it.each([['root@pam'], ['root@pam!rootless'], ['root@pam!roo'], ['admin@pve!root']])('and that never came, then shut down by %s, whose shutdown is not ours: no template', async user => {
      const id = await lost(false)
      tick(MIN)
      pve.byHand('qmshutdown', COPY, user)
      await neverMade(id, 'build_stopped')
      expect(sent('/status/shutdown')).toBe(1)
    })

    it('recorded by an older version, which did not say of which start: off, it is no template', async () => {
      const id = await lost()
      await prismaTest.vdiTemplateBuild.update({ where: { id }, data: { upid: '' } })
      byHand('qmstart', 'qmshutdown')
      await neverMade(id, 'build_stopped')
    })

    it('recorded by an older version, and still on: is looked at and asked again', async () => {
      const id = await lost(false)
      await prismaTest.vdiTemplateBuild.update({ where: { id }, data: { upid: '' } })
      for (let i = 0; i < 4; i++) await pass()
      expect(await row(id)).toMatchObject({ step: 'done' })
      expect(sent('/status/shutdown')).toBe(2)
    })
  })

  it.each([[true], [false]])('a copy that the manager of HA shuts down (done by then: %s), maybe by force, is never a template', async done => {
    const id = await at('stop')
    pve.ha = true
    await pass()
    expect(await row(id)).toMatchObject({ step: 'stop', upid: expect.stringContaining(':hashutdown:500:') })
    tick(10_000)
    // Even under the account of our token.
    if (done) pve.byHand('qmshutdown', COPY, OURS)
    await neverMade(id, 'build_interrupted')
    expect(sent('/status/shutdown')).toBe(1)
  })

  it('a copy that someone reset between the last look and its shutdown is never a template', async () => {
    const id = await at('stop')
    pve.before = ({ method, path }) => {
      if (method !== 'POST' || !path.endsWith('/status/shutdown')) return
      pve.byHand('qmreset', COPY)
      tick(5_000)
    }
    await pass()
    pve.before = () => {}
    await neverMade(id, 'build_interrupted')
  })

  it('a Windows that restarted by itself is not shut down as a sealed one: it is asked again', async () => {
    const id = await at('stop')
    m.sysprepState.mockResolvedValue({ status: 'pending' })
    for (let i = 0; i < 5; i++) await pass()
    expect(sent('/status/shutdown')).toBe(0)
    m.sysprepState.mockResolvedValue({ status: 'failed', detail: 'x' })
    await neverMade(id, 'build_interrupted')
  })

  it('nor one that restarted between the look and the shutdown', async () => {
    const id = await at('stop')
    m.sysprepState.mockReset().mockResolvedValueOnce({ status: 'sealed' }).mockResolvedValue({ status: 'pending' })
    await pass(); await pass()
    expect(m.sysprepState.mock.calls.length).toBeGreaterThan(1)
    expect(sent('/status/shutdown')).toBe(0)
    expect(await row(id)).toMatchObject({ step: 'stop', upid: null })
  })

  it.each(['win11', 'l26'])('%s: says it is sealed, then leaves the second question open: three times, not 20 min', async ostype => {
    source.config.ostype = ostype
    before = JSON.stringify(source)
    m.linuxSealState.mockResolvedValue({ status: 'sealed' })
    const id = await at('stop')
    const state = ostype === 'l26' ? m.linuxSealState : m.sysprepState
    let asked = 0
    // Every second question ends on the time it is given.
    state.mockReset().mockImplementation(async () => (++asked % 2 ? { status: 'sealed' } : { status: 'pending' }))
    for (let i = 0; i < 3; i++) await pass()
    expect(await row(id)).toMatchObject({ step: 'stop', error: null })
    expect(asked).toBe(6)
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_stop_failed' })
    expect(copy().status).toBe('stopped')
    expect([asked, sent('/status/shutdown'), sent('/template')]).toEqual([6, 0, 0])
  })

  it.each([['qmreset'], ['qmstart']] as const)('a copy that ran again after its shutdown (%s) is never a template, on or off', async how => {
    for (const off of [true, false]) {
      await truncate(['vdi_template_builds', 'vdi_templates'])
      pve.vms.delete(COPY)
      pve.slow.delete('qmshutdown')
      const id = await at('stop')
      await pass()
      pve.byHand(how, COPY)
      if (off) pve.crash(COPY)
      await neverMade(id, 'build_interrupted')
    }
  })

  it('nor is one that was moved to another node since: only its first node knows what it did', async () => {
    const id = await at('stop')
    await pass()
    copy().node = 'pve2'
    await neverMade(id, 'build_interrupted')
  })

  it.each([[600], [-600]])('a node whose clock is %i s off: the build ends, and a copy that ran again is still seen', async skew => {
    pve.skew = skew
    const id = await at('convert')
    await pass(); await pass()
    expect(await row(id)).toMatchObject({ step: 'done' })
    await truncate(['vdi_template_builds', 'vdi_templates'])
    pve.vms.delete(COPY)
    const other = await at('convert')
    pve.byHand('qmstart', COPY)
    pve.byHand('qmshutdown', COPY)
    await pass()
    expect(await row(other)).toMatchObject({ step: 'error', error: 'build_interrupted' })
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

  it('nor is one that was started and stopped again', async () => {
    const id = await at('convert')
    pve.byHand('qmstart', COPY)
    pve.byHand('qmstop', COPY)
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_interrupted' })
    expect(sent('/template')).toBe(0)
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

describe.each(['win11', 'l26'])('a %s copy in convert', ostype => {
  beforeEach(() => {
    Object.assign(source.config, { ostype, scsi1: 'local-lvm:vm-100-cloudinit,media=cdrom,size=4M' })
    before = JSON.stringify(source)
    m.linuxSealState.mockResolvedValue({ status: 'sealed' })
  })
  const byHand = (...types: ByHand[]) => { for (const type of types) { tick(MIN); pve.byHand(type, COPY) } }
  const lost = () => new Error('read ECONNRESET')
  const isCut = () => [copy().config.net0, copy().config.net1].map(net => net.includes('link_down=1'))
  /** Its cards are put back, and its conversion is refused, or never gets there. */
  const cardsBack = async () => {
    const id = await at('convert')
    refuses('/template')
    await pass()
    pve.before = () => {}
    expect(isCut()).toEqual([false, true])
    expect(await row(id)).toMatchObject({ step: 'convert', upid: expect.stringContaining(':qmshutdown:') })
    return id
  }
  /** Proxmox shows a template, which this build must not take for its own. */
  const notOurs = async (id: string, errorDetail: string | null = null) => {
    const writes = pve.writes().length
    await pass(); await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_interrupted', errorDetail })
    expect(audits().map(a => a.details?.phase)).not.toContain('done')
    // A pool may clone it already.
    expect(pve.writes()).toHaveLength(writes)
  }

  it('whose conversion was ours, its answer lost: a template', async () => {
    const id = await at('convert')
    pve.after = ({ path }) => { if (path.endsWith('/template')) throw lost() }
    await pass()
    pve.after = () => {}
    expect(await row(id)).toMatchObject({ step: 'convert', upid: expect.stringContaining(':qmshutdown:') })
    restarted()
    await pass()
    expect(await row(id)).toMatchObject({ step: 'done' })
    expect(sent('/template')).toBe(1)
  })

  it('that is a template before its disks are: waited for', async () => {
    const id = await cardsBack()
    copy().config.template = 1
    await pass()
    expect(await row(id)).toMatchObject({ step: 'convert', error: null })
    byHand('qmtemplate')
    await pass()
    expect(await row(id)).toMatchObject({ step: 'done' })
  })

  it('started, shut down and converted by hand while ProxCenter was down: not done', async () => {
    const id = await at('convert')
    restarted()
    byHand('qmstart', 'qmshutdown', 'qmtemplate')
    await notOurs(id)
  })

  it('the same once its cards are back', async () => {
    const id = await cardsBack()
    restarted()
    byHand('qmstart', 'qmshutdown', 'qmtemplate')
    await notOurs(id)
  })

  it('converted by hand with its cards still cut: not done', async () => {
    const id = await at('convert')
    byHand('qmtemplate')
    await notOurs(id)
    expect(isCut()).toEqual([true, true])
  })

  it('converted by hand without its drive for cloud-init: not done', async () => {
    const id = await cardsBack()
    delete copy().config.scsi1
    byHand('qmtemplate')
    await notOurs(id, 'cloud_drive_changed')
  })

  it('over which a backup was restored: not converted', async () => {
    const id = await at('convert')
    byHand('qmrestore')
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_interrupted' })
    expect(sent('/template')).toBe(0)
  })

  describe.each<[string, Record<string, string>]>([
    ['its host', { virtiofs0: 'home,cache=auto' }],
    ['the disk of another VM', { scsi2: 'local-lvm:vm-100-disk-0,size=60G' }],
  ])('that got to reach %s', (_what, reaches) => {
    const refused = async (id: string) => {
      await pass()
      expect(await row(id)).toMatchObject({ step: 'error', error: 'build_host_access', errorDetail: null })
      expect(sent('/template')).toBe(0)
    }

    it('since its boot: not converted', async () => {
      const id = await at('convert')
      Object.assign(copy().config, reaches)
      await refused(id)
      expect(isCut()).toEqual([true, true])
    })

    it('between the look and the write: nothing is written', async () => {
      const id = await at('convert')
      const writes = pve.writes().length
      let looks = 0
      pve.before = ({ path }) => { if (path.startsWith('/cluster/resources') && ++looks === 2) Object.assign(copy().config, reaches) }
      await pass()
      expect(pve.writes()).toHaveLength(writes)
      await refused(id)
    })

    it('between the change of its cards and its conversion: not converted, and cut again', async () => {
      const id = await at('convert')
      pve.after = ({ method, path }) => { if (method === 'PUT' && path.endsWith('/config')) { pve.after = () => {}; Object.assign(copy().config, reaches) } }
      await pass()
      expect(isCut()).toEqual([false, true])
      await refused(id)
      expect(isCut()).toEqual([true, true])
    })

    it('and converted by hand: not done', async () => {
      const id = await cardsBack()
      Object.assign(copy().config, reaches)
      byHand('qmtemplate')
      await pass()
      expect(await row(id)).toMatchObject({ step: 'error', error: 'build_host_access' })
    })
  })

  describe('that is given up once its cards are back', () => {
    it('is cut again, off, when Proxmox refuses the conversion for 5 min', async () => {
      const id = await cardsBack()
      refuses('/template')
      for (let i = 0; i < 10; i++) await pass()
      expect(await row(id)).toMatchObject({ step: 'error', error: 'build_convert_failed' })
      expect(copy().status).toBe('stopped')
      expect(isCut()).toEqual([true, true])
    })

    it('is stopped first when someone started it', async () => {
      const id = await cardsBack()
      const writes = pve.writes().length
      byHand('qmstart')
      await pass()
      expect(await row(id)).toMatchObject({ step: 'error', error: 'build_interrupted' })
      expect(copy().status).toBe('stopped')
      expect(isCut()).toEqual([true, true])
      expect(pve.writes().slice(writes).map(c => `${c.method} ${c.path.split('/500')[1]}`)).toEqual(['POST /status/stop', 'PUT /config'])
    })

    it('is tried again until it is cut, its error written down', async () => {
      const id = await cardsBack()
      byHand('qmstart')
      refuses('/config')
      await pass()
      expect(await row(id)).toMatchObject({ step: 'convert', error: 'build_interrupted' })
      expect(copy().status).toBe('stopped')
      pve.before = () => {}
      await pass()
      expect(await row(id)).toMatchObject({ step: 'error', error: 'build_interrupted' })
      expect(isCut()).toEqual([true, true])
      expect(failures()).toHaveLength(1)
    })
  })
})

describe('a Linux template', () => {
  /** The unit that cleans, as systemd has it: started once, and forgotten by a restart. */
  let unit: { state: 'inactive' | 'running' | 'ended' | 'failed'; starts: number; detail: string }

  beforeEach(() => {
    Object.assign(source.config, { name: 'debian-gnome', ostype: 'l26', scsi1: 'local-lvm:vm-100-cloudinit,media=cdrom,size=4M' })
    before = JSON.stringify(source)
    unit = { state: 'inactive', starts: 0, detail: '' }
    m.startLinuxSeal.mockImplementation(async () => {
      if (unit.state === 'inactive' || unit.state === 'failed') Object.assign(unit, { state: 'running', starts: unit.starts + 1 })
      return { ok: true }
    })
    m.linuxSealState.mockImplementation(async () => {
      if (unit.state === 'ended') return { status: 'sealed' }
      if (unit.state === 'failed') return { status: 'failed', detail: unit.detail }
      return { status: 'pending', ...(unit.state === 'inactive' && { detail: 'not_started' }) }
    })
  })

  /** As `at`, with a unit that ends its work before `stop`. */
  const linuxAt = async (step: 'boot' | 'sysprep' | 'wait_off' | 'stop' | 'convert') => {
    if (step !== 'stop' && step !== 'convert') return at(step)
    const id = await at('wait_off')
    unit.state = 'ended'
    await pass()
    if (step === 'convert') { await pass(); await pass() }
    expect(await row(id)).toMatchObject({ step })
    return id
  }
  const neverMade = async (id: string, passes: number, error: Record<string, unknown>) => {
    for (let i = 0; i < passes; i++) await pass()
    expect(await row(id)).toMatchObject({ step: 'error', ...error })
    expect(copy().status).toBe('stopped')
    expect(sent('/template')).toBe(0)
  }

  it('goes through the steps of a Windows one, and nothing of Windows is asked of it', async () => {
    const id = await at('copy')
    expect(await row(id)).toMatchObject({ system: 'linux' })
    cloneEnds()
    await pass(); await pass()
    expect(await row(id)).toMatchObject({ step: 'boot' })
    expect(m.asked).toEqual([])
    await pass()
    expect(await row(id)).toMatchObject({ step: 'sysprep', system: 'linux' })
    const target = expect.objectContaining({ node: 'pve1', vmid: COPY })
    expect(m.linuxSource).toHaveBeenCalledExactlyOnceWith(target, { cloudDrive: true }, expect.any(AbortSignal))
    expect(m.startLinuxSeal).not.toHaveBeenCalled()
    await pass()
    expect(await row(id)).toMatchObject({ step: 'wait_off' })
    expect(m.startLinuxSeal).toHaveBeenCalledExactlyOnceWith(target, { cloudDrive: true }, expect.any(AbortSignal))
    await pass()
    expect(await row(id)).toMatchObject({ step: 'wait_off' })
    unit.state = 'ended'
    await pass()
    expect(await row(id)).toMatchObject({ step: 'stop' })
    expect(sent('/status/shutdown')).toBe(0)
    await pass()
    expect(pve.writes(COPY).filter(c => c.path.endsWith('/status/shutdown')).map(c => c.params)).toEqual([{ timeout: '300' }])
    await pass(); await pass(); await pass()
    expect(await row(id)).toMatchObject({ step: 'done', system: 'linux', error: null, errorDetail: null })
    expect(copy()).toMatchObject({ status: 'stopped', config: { template: 1, scsi0: expect.stringContaining('base-500') } })
    expect(copy().config.net0).not.toContain('link_down')
    expect(m.asked.map(a => a.system)).not.toContain('windows')
    expect(sent('/status/stop')).toBe(0)
  })

  it('knows the drive of cloud-init from the copy, not from its source', async () => {
    const id = await at('copy')
    cloneEnds()
    delete copy().config.scsi1
    for (let i = 0; i < 4; i++) await pass()
    expect(await row(id)).toMatchObject({ step: 'wait_off' })
    for (const f of [m.linuxSource, m.startLinuxSeal]) expect(f.mock.calls.map(c => c[1])).toEqual([{ cloudDrive: false }])
  })

  it.each(['windows', 'other'])('declared Linux, but its agent says %s: refused, and nothing more is asked', async type => {
    const id = await at('boot')
    m.guestOs.mockResolvedValue({ status: 'ok', type })
    await neverMade(id, 2, { error: 'build_not_linux', errorDetail: null, system: 'linux' })
    for (const f of [m.linuxSource, m.startLinuxSeal, m.linuxSealState]) expect(f).not.toHaveBeenCalled()
  })

  it.each(['agent_too_old', 'agent_refused'])('whose agent cannot say its system (%s) is told by its own look', async detail => {
    const id = await at('boot')
    m.guestOs.mockResolvedValue({ status: 'pending', detail })
    await pass()
    expect(m.linuxSource).toHaveBeenCalledTimes(1)
    expect(await row(id)).toMatchObject({ step: 'sysprep' })
  })

  it('whose agent is silent, then whose system takes two minutes to start, is waited for', async () => {
    const id = await at('boot')
    m.guestOs.mockResolvedValueOnce({ status: 'pending' })
    await pass()
    expect(m.linuxSource).not.toHaveBeenCalled()
    m.linuxSource.mockResolvedValue({ status: 'pending', detail: 'system_starting' })
    for (let i = 0; i < 5; i++) await pass()
    expect(await row(id)).toMatchObject({ step: 'boot', error: null })
    m.linuxSource.mockResolvedValue({ status: 'ready' })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'sysprep' })
  })

  it('that never ends its start: 15 min, with what it said', async () => {
    const id = await at('boot')
    m.linuxSource.mockResolvedValue({ status: 'pending', detail: 'system_starting' })
    await neverMade(id, 30, { error: 'build_timeout', errorDetail: 'system_starting' })
  })

  it.each([
    ['build_linux_incomplete', 'gnome-remote-desktop, dconf'],
    ['build_linux_unsupported', null],
    ['build_used_desktop', null],
    ['build_domain_joined', null],
    ['build_disk_encrypted', null],
    ['build_fixed_network', null],
  ])('is refused with %s: stopped, kept, never cleaned', async (code, detail) => {
    const id = await at('boot')
    m.linuxSource.mockResolvedValue({ status: 'refused', code, ...(detail && { detail }) })
    await neverMade(id, 2, { error: code, errorDetail: detail, system: 'linux', vmid: COPY })
    expect(m.startLinuxSeal).not.toHaveBeenCalled()
  })

  it('is cleaned once and made, with a ProxCenter started again at every pass', async () => {
    const id = await at('copy')
    cloneEnds()
    for (let i = 0; i < 12; i++) {
      restarted()
      if ((await row(id))?.step === 'wait_off') unit.state = 'ended'
      await pass()
    }
    expect(await row(id)).toMatchObject({ step: 'done' })
    expect(unit.starts).toBe(1)
    expect([sent('/status/start'), sent('/status/shutdown'), sent('/template')]).toEqual([1, 1, 1])
  })

  it.each([[false], [true]])('whose answer to the start of the cleaning was lost: one cleaning (ProxCenter started again: %s)', async again => {
    const id = await at('sysprep')
    m.startLinuxSeal.mockImplementationOnce(async () => {
      Object.assign(unit, { state: 'running', starts: 1 })
      return { ok: false, detail: 'agent_silent' }
    })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'sysprep', error: null })
    if (again) restarted()
    await pass()
    expect(await row(id)).toMatchObject({ step: 'wait_off' })
    expect(unit.starts).toBe(1)
  })

  it('whose lost start already failed is not cleaned again: its reason is kept', async () => {
    const id = await at('sysprep')
    m.startLinuxSeal.mockImplementationOnce(async () => {
      Object.assign(unit, { state: 'failed', starts: 1, detail: 'packages: packages_busy 0x00000001' })
      return { ok: false, detail: 'agent_silent' }
    })
    await pass()
    await neverMade(id, 1, { error: 'build_seal_failed', errorDetail: 'packages: packages_busy 0x00000001' })
    expect(unit.starts).toBe(1)
  })

  it('whose cleaning cannot be started fails with the reason', async () => {
    const id = await at('sysprep')
    m.startLinuxSeal.mockResolvedValue({ ok: false, detail: 'launch: CalledProcessError 0x00000001' })
    await neverMade(id, 1, { error: 'build_seal_failed', errorDetail: 'launch: CalledProcessError 0x00000001' })
  })

  it('with something left names it, in the row and in the audit', async () => {
    const id = await at('wait_off')
    Object.assign(unit, { state: 'failed', detail: 'leases, journal' })
    await neverMade(id, 1, { error: 'build_seal_failed', errorDetail: 'leases, journal' })
    expect(failures()).toEqual([expect.objectContaining({ errorMessage: 'build_seal_failed', details: expect.objectContaining({ step: 'wait_off', detail: 'leases, journal' }) })])
  })

  it('whose cleaning takes all the time of its unit can still say why it failed', async () => {
    const seconds = Number(/RuntimeMaxSec=(\d+)/.exec(START_LINUX_SEAL_SCRIPT)?.[1])
    expect(seconds).toBeGreaterThan(0)
    const id = await at('wait_off')
    // systemd gives a unit 90 s more to end.
    for (let i = 0; i < (seconds + 90) / 30; i++) await pass()
    expect(await row(id)).toMatchObject({ step: 'wait_off', error: null })
    Object.assign(unit, { state: 'failed', detail: 'seal: timeout 0x00000001' })
    await neverMade(id, 1, { error: 'build_seal_failed', errorDetail: 'seal: timeout 0x00000001' })
  })

  it('that says nothing any more: 30 min', async () => {
    const id = await at('wait_off')
    m.linuxSealState.mockResolvedValue({ status: 'pending' })
    await neverMade(id, 61, { error: 'build_seal_timeout', errorDetail: null })
  })

  it.each([['wait_off'], ['stop']] as const)('that restarted by itself in %s says so twice: the build ends, it is neither cleaned again nor shut down as a sealed one', async step => {
    const id = await linuxAt(step)
    unit.state = 'inactive'
    await pass()
    expect(await row(id)).toMatchObject({ step, error: null })
    await neverMade(id, 1, { error: 'build_interrupted', errorDetail: 'not_started' })
    expect(unit.starts).toBe(1)
    expect(sent('/status/shutdown')).toBe(0)
  })

  it('that says so once only, between two looks at its work, goes on', async () => {
    const id = await at('wait_off')
    for (let i = 0; i < 3; i++) {
      m.linuxSealState.mockResolvedValueOnce({ status: 'pending', detail: 'not_started' })
      await pass(); await pass()
    }
    expect(await row(id)).toMatchObject({ step: 'wait_off', error: null })
  })

  describe('whose drive for cloud-init is not what it was', () => {
    const changed = { error: 'build_interrupted', errorDetail: 'cloud_drive_changed' }
    const gone = () => { delete copy().config.scsi1 }

    it.each([['boot'], ['sysprep'], ['wait_off'], ['stop'], ['convert']] as const)('in %s, with a ProxCenter started again: never a template', async step => {
      const id = await linuxAt(step)
      restarted()
      gone()
      const cleanings = unit.starts
      await neverMade(id, 1, changed)
      expect(unit.starts).toBe(cleanings)
    })

    it('nor one that got a drive', async () => {
      const id = await at('copy')
      cloneEnds()
      gone()
      for (let i = 0; i < 4; i++) await pass()
      copy().config.ide2 = 'local-lvm:vm-500-cloudinit,media=cdrom'
      await neverMade(id, 1, changed)
    })

    it.each([['sysprep'], ['stop'], ['convert']] as const)('between the look of %s and its write: nothing is written', async step => {
      const id = await linuxAt(step)
      let looks = 0
      pve.before = ({ path }) => { if (path.startsWith('/cluster/resources') && ++looks === 2) gone() }
      const cleanings = unit.starts
      const shutdowns = sent('/status/shutdown')
      await pass()
      expect([unit.starts, sent('/status/shutdown')]).toEqual([cleanings, shutdowns])
      await neverMade(id, 1, changed)
    })

    it('between the change of its cards and its conversion', async () => {
      const id = await linuxAt('convert')
      pve.after = ({ method, path }) => { if (method === 'PUT' && path.endsWith('/config')) gone() }
      await neverMade(id, 2, changed)
    })
  })

  it('is asked with the drives it really starts with, a change that waits for that start included', async () => {
    const id = await at('copy')
    cloneEnds()
    copy().pending = { scsi1: null }
    for (let i = 0; i < 4; i++) await pass()
    expect(await row(id)).toMatchObject({ step: 'wait_off' })
    for (const f of [m.linuxSource, m.startLinuxSeal]) expect(f.mock.calls.map(c => c[1])).toEqual([{ cloudDrive: false }])
  })

  it('that restarted between the look and the shutdown is not shut down as a sealed one', async () => {
    await linuxAt('stop')
    m.linuxSealState.mockImplementationOnce(async () => {
      unit.state = 'inactive'
      return { status: 'sealed' }
    })
    await pass(); await pass()
    expect(sent('/status/shutdown')).toBe(0)
  })

  it('that was started again once cleaned and off is never a template', async () => {
    const id = await linuxAt('convert')
    pve.byHand('qmstart', COPY)
    pve.byHand('qmshutdown', COPY)
    await neverMade(id, 1, { error: 'build_interrupted' })
  })

  it('where something came back before the shutdown: never a template, and the audit names it', async () => {
    const id = await linuxAt('stop')
    Object.assign(unit, { state: 'failed', detail: 'journal' })
    await neverMade(id, 1, { error: 'build_interrupted', errorDetail: 'journal' })
    expect(sent('/status/shutdown')).toBe(0)
    expect(failures()).toEqual([expect.objectContaining({ details: expect.objectContaining({ step: 'stop', detail: 'journal' }) })])
  })

  it.each([['sysprep'], ['wait_off'], ['stop']] as const)('found off in %s: never a template, never started again', async step => {
    const id = await linuxAt(step)
    pve.crash(COPY)
    await neverMade(id, 3, { error: 'build_stopped' })
    expect(sent('/status/start')).toBe(1)
  })

  it.each([['boot'], ['sysprep'], ['wait_off'], ['stop'], ['convert']] as const)('whose VMID is another VM in %s: nothing is asked nor written', async step => {
    const id = await linuxAt(step)
    pve.add({ vmid: COPY, status: 'running', config: { name: 'payroll', ostype: 'l26', net0: NETS.net0 } })
    const [writes, asked] = [pve.writes().length, m.asked.length]
    for (let i = 0; i < 4; i++) await pass()
    expect([pve.writes().length, m.asked.length]).toEqual([writes, asked])
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_copy_missing' })
  })

  it('deleted while it is cleaned: stopped, destroyed, and nothing more is asked', async () => {
    const id = await at('wait_off')
    const asked = m.asked.length
    await prismaTest.vdiTemplateBuild.updateMany({ where: { id }, data: { step: 'deleting' } })
    await pass()
    expect(pve.vms.has(COPY)).toBe(false)
    expect(await row(id)).toBeNull()
    expect(m.asked).toHaveLength(asked)
  })

  it('and a Windows one take their turn on a connection', async () => {
    const first = await at('wait_off')
    pve.add({ vmid: 101, config: { name: 'win-crm', ostype: 'win10', agent: '1', scsi0: 'local-lvm:vm-101-disk-0,size=40G', net0: NETS.net0 } })
    const second = await begun({ sourceVmid: 101, name: 'crm-tpl' })
    cloneEnds()
    for (let i = 0; i < 3; i++) await pass()
    expect([(await row(first))?.step, (await row(second))?.step]).toEqual(['wait_off', 'copy'])
    unit.state = 'ended'
    sealed()
    for (let i = 0; i < 16; i++) await pass()
    expect(await row(first)).toMatchObject({ step: 'done', system: 'linux' })
    expect(await row(second)).toMatchObject({ step: 'done', system: 'windows' })
  })
})

describe('a copy that reaches its host', () => {
  const REACHES = { virtiofs0: 'home,cache=auto' }

  it.each(['win11', 'l26'])('%s: is never started, and is left to a deletion', async ostype => {
    source.config.ostype = ostype
    before = JSON.stringify(source)
    const id = await at('copy')
    // As if the source got it between the last checks and the clone.
    cloneEnds()
    Object.assign(copy().config, REACHES)
    for (let i = 0; i < 4; i++) await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_host_access', errorDetail: null, vmid: COPY })
    expect(copy().status).toBe('stopped')
    expect(sent('/status/start')).toBe(0)
    expect(m.asked).toEqual([])
    await prismaTest.vdiTemplateBuild.updateMany({ where: { id }, data: { step: 'deleting' } })
    await pass()
    expect(pve.vms.has(COPY)).toBe(false)
    expect(await row(id)).toBeNull()
  })

  it.each([
    ['a folder it only gets at its start', () => { copy().pending = REACHES }],
    ['a disk of its host', () => { copy().config.scsi2 = '/dev/disk/by-id/ata-WDC_WD40,size=4T' }],
    ['the disk of another VM', () => { copy().config.scsi2 = 'local-lvm:vm-100-disk-0,size=60G' }],
  ])('by %s: is never started, for both systems', async (_what, change) => {
    for (const ostype of ['win11', 'l26']) {
      await truncate(['vdi_template_builds', 'vdi_templates'])
      pve.vms.delete(COPY)
      source.config.ostype = ostype
      before = JSON.stringify(source)
      const id = await at('copy')
      cloneEnds()
      change()
      for (let i = 0; i < 4; i++) await pass()
      expect(await row(id)).toMatchObject({ step: 'error', error: 'build_host_access' })
      expect(copy().status).toBe('stopped')
    }
    expect(sent('/status/start')).toBe(0)
  })

  it('since the look of the step, right before its start: is not started either', async () => {
    const id = await at('copy')
    cloneEnds()
    await pass()
    let looks = 0
    pve.before = ({ path }) => { if (path.startsWith('/cluster/resources') && ++looks === 2) Object.assign(copy().config, REACHES) }
    await pass()
    expect(await row(id)).toMatchObject({ step: 'boot' })
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_host_access' })
    expect(sent('/status/start')).toBe(0)
  })

  it('and that runs all the same: is stopped before anything is asked of it', async () => {
    const id = await at('boot')
    Object.assign(copy().config, REACHES)
    await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_host_access' })
    expect(copy().status).toBe('stopped')
    expect(m.asked).toEqual([])
  })
})

describe('a system this version does not know', () => {
  const unknown = (id: string) => prismaTest.vdiTemplateBuild.update({ where: { id }, data: { system: 'haiku' } })

  it.each([
    ['boot', 'build_not_windows'],
    ['sysprep', 'build_not_windows'],
    ['wait_off', 'build_not_windows'],
    ['stop', 'build_interrupted'],
  ] as const)('in %s: nothing is run in the copy, which is stopped, and the build ends', async (step, error) => {
    const id = await at(step)
    await unknown(id)
    const asked = m.asked.length
    for (let i = 0; i < 3; i++) await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error, errorDetail: null, system: 'haiku' })
    expect(copy().status).toBe('stopped')
    expect(m.asked).toHaveLength(asked)
    expect([sent('/status/shutdown'), sent('/template')]).toEqual([0, 0])
    expect(failures()).toHaveLength(1)
    expect(failures()[0].details).not.toHaveProperty('detail')
  })

  it.each([['copy'], ['boot']] as const)('found off in %s: is refused without a start', async step => {
    const id = await at(step)
    if (step === 'copy') cloneEnds()
    else pve.crash(COPY)
    await unknown(id)
    const starts = sent('/status/start')
    for (let i = 0; i < 3; i++) await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_not_windows', errorDetail: null })
    expect(copy().status).toBe('stopped')
    expect(sent('/status/start')).toBe(starts)
  })

  it('in convert: its seal was proven before its shutdown, and nothing is asked', async () => {
    const id = await at('convert')
    await unknown(id)
    const asked = m.asked.length
    await pass(); await pass()
    expect(await row(id)).toMatchObject({ step: 'done' })
    expect(m.asked).toHaveLength(asked)
  })

  it.each([['boot'], ['wait_off'], ['stop']] as const)('deleted in %s: its copy is stopped and destroyed, never asked to shut down', async step => {
    const id = await at(step)
    await unknown(id)
    await prismaTest.vdiTemplateBuild.updateMany({ where: { id }, data: { step: 'deleting' } })
    const asked = m.asked.length
    await pass()
    expect(pve.vms.has(COPY)).toBe(false)
    expect(await row(id)).toBeNull()
    expect(m.asked).toHaveLength(asked)
    expect(sent('/status/shutdown')).toBe(0)
  })
})

describe('the VM under the VMID', () => {
  const other = () => pve.add({ vmid: COPY, status: 'running', config: { name: 'payroll', net0: NETS.net0 } })

  it.each([['copy'], ['boot'], ['sysprep'], ['wait_off'], ['stop'], ['convert']] as const)('now another one, in %s: is never touched, and the build fails', async step => {
    const id = await at(step)
    if (step === 'copy') cloneEnds()
    other()
    const writes = pve.writes().length
    const asked = [m.windowsState, m.startSysprep, m.sysprepState].flatMap(f => f.mock.calls).length
    for (let i = 0; i < 70; i++) await pass()
    expect(pve.writes()).toHaveLength(writes)
    expect([m.windowsState, m.startSysprep, m.sysprepState].flatMap(f => f.mock.calls).length).toBe(asked)
    expect(await row(id)).toMatchObject({ step: 'error', error: step === 'copy' ? 'build_copy_failed' : 'build_copy_missing' })
    expect(copy()).toMatchObject({ status: 'running', config: { name: 'payroll' } })
  })

  it.each([['boot'], ['wait_off'], ['stop'], ['convert']] as const)('with our name but without our mark, in %s, is not ours', async step => {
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
    sealed()
    await pass()
    expect(await row(id)).toMatchObject({ step: 'stop' })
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

  it.each([['boot'], ['sysprep'], ['wait_off'], ['stop'], ['convert']] as const)('in %s: its copy is stopped, destroyed, and the row goes', async step => {
    const id = await at(step)
    await remove(id)
    await pass()
    expect(pve.vms.has(COPY)).toBe(false)
    const [stop, destroy] = pve.writes(COPY).slice(-2)
    expect([stop.path, destroy.method]).toEqual([`/nodes/pve1/qemu/${COPY}/status/stop`, 'DELETE'])
    expect(await row(id)).toBeNull()
    expect(audits().at(-1)).toMatchObject({ action: 'vdi.template.build_delete', resourceId: id, details: { vm: 'destroyed', vmGone: false, vmid: COPY } })
  })

  it('during the copy: the task is stopped, and no VM is left', async () => {
    const id = await at('copy')
    await remove(id)
    await pass()
    expect(pve.writes().at(-1)).toMatchObject({ method: 'DELETE', path: expect.stringContaining('/tasks/') })
    await pass()
    expect(pve.vms.has(COPY)).toBe(false)
    expect(await row(id)).toBeNull()
    expect(audits().at(-1)).toMatchObject({ action: 'vdi.template.build_delete', details: { vm: 'gone', vmGone: true } })
  })

  it.each([[true], [false]])('during the copy, whose task had to be killed (first disk copied: %s): the locked VM it left is never forgotten', async firstDisk => {
    pve.firstDisk = firstDisk
    pve.killsClones = true
    const id = await at('copy')
    await remove(id)
    for (let i = 0; i < 5; i++) await pass(10 * MIN)
    expect(copy().config.lock).toBe('clone')
    expect(await row(id)).toMatchObject({ step: 'deleting', error: 'build_locked_copy', vmid: COPY })
    expect(pve.writes(COPY)).toEqual([])
    // The administrator unlocks it, and removes it unless it is known to be ours.
    delete copy().config.lock
    if (!firstDisk) pve.vms.delete(COPY)
    await pass()
    expect(pve.vms.has(COPY)).toBe(false)
    expect(await row(id)).toBeNull()
  })

  it('during a copy nobody recorded that was killed: says so once no clone of the source runs', async () => {
    pve.after = ({ path }) => { if (path.endsWith('/clone')) throw new Error('fetch failed') }
    const id = await begun()
    pve.after = () => {}
    await remove(id)
    for (let i = 0; i < 5; i++) await pass(10 * MIN)
    expect(await row(id)).toMatchObject({ step: 'deleting', error: null })
    cloneEnds(KILLED)
    for (let i = 0; i < 3; i++) await pass()
    expect(await row(id)).toMatchObject({ step: 'deleting', error: 'build_locked_copy' })
  })

  it('whose copy became the template of a pool: is refused, and has to be asked for again', async () => {
    const id = await at('wait_off')
    copy().status = 'stopped'
    copy().config.template = 1
    const pool = await prismaTest.vdiPool.create({ data: { id: 'p1', connectionId: 'c1', name: 'p1', templateVmid: COPY, templateNode: 'pve1', namePattern: 'x-{n}', minSize: 0, maxSize: 1, spareCount: 0, enabled: false } })
    await remove(id)
    const writes = pve.writes().length
    await pass(); await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'template_in_use' })
    expect(pve.writes()).toHaveLength(writes)
    await prismaTest.vdiPool.delete({ where: { id: pool.id } })
    await pass()
    expect(pve.vms.has(COPY)).toBe(true)
    await remove(id)
    await pass()
    expect(pve.vms.has(COPY)).toBe(false)
  })

  it('while it is being shut down: that is stopped too', async () => {
    const id = await at('stop')
    pve.slow.add('qmshutdown')
    await pass()
    await remove(id)
    await pass(); await pass()
    expect(pve.vms.has(COPY)).toBe(false)
    expect(await row(id)).toBeNull()
  })

  it.each([[true], [false]])('after a shutdown whose answer was lost (it arrived: %s): what runs is found and ended, never fought with', async arrived => {
    const id = await at('stop')
    pve.slow.add('qmshutdown')
    const drop = ({ path }: { path: string }) => { if (path.endsWith('/status/shutdown')) throw new Error('read ECONNRESET') }
    if (arrived) pve.after = drop
    else pve.before = drop
    await pass()
    pve.after = () => {}
    // Proxmox holds the VM for the shutdown: whatever else is asked waits for its lock, and fails.
    pve.before = ({ method, path }) => {
      const held = [...pve.tasks.values()].some(t => t.type === 'qmshutdown' && t.status === 'running')
      if (held && method !== 'GET' && !path.includes('/tasks/')) throw Object.assign(new Error("PVE 500: can't lock file - got timeout"), { statusCode: 500 })
    }
    await remove(id)
    for (let i = 0; i < 3; i++) {
      await pass()
      expect((await row(id))?.error ?? null).toBeNull()
    }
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
    expect(audits().at(-1)).toMatchObject({ details: { vm: 'not_ours', vmGone: false } })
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
    expect(audits().at(-1)).toMatchObject({ action: 'vdi.template.build_delete', details: { vm: 'unreachable', vmGone: false } })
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
    await makeBuild({ id: 'odd', tenantId: 'default', connectionId: 'c1', sourceVmid: 1, sourceNode: 'x', node: 'x', name: 'odd', step: 'unknown', stepAt: NOW, createdBy: 'admin', createdAt: new Date(0) })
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
    ['on a disk of its host', () => { source.config.scsi1 = '/dev/disk/by-id/ata-WDC_WD40,size=4T' }, 'source_host_access', 400],
    ['of another system', () => { source.config.ostype = 'other' }, 'source_unsupported_system', 400],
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

  describe('free space', () => {
    const GIB = 1024 ** 3
    const local = () => pve.storages.find(s => s.storage === 'local-lvm')!

    // 60 GiB and twice 4 MiB, and a tenth more.
    it.each([[66, 'not_enough_space'], [67, null]])('%i GiB free for a source of 60: %s', async (gib, code) => {
      local().avail = gib * GIB
      if (code === null) return void await begun()
      expect(await refusal()).toMatchObject({ code, status: 409 })
      await nothingDone()
    })

    it('counts every disk, on the storage each one is copied to', async () => {
      pve.storages.push({ ...local(), storage: 'second' })
      withSource(() => { source.config.scsi1 = 'second:vm-100-disk-3,size=2T' })
      expect((await refusal()).code).toBe('not_enough_space')
      pve.storages.at(-1)!.avail = 3 * 1024 * GIB
      await begun()
      // All of them on the one that is asked for.
      expect((await refusal({ name: 'b', storage: 'local-lvm' })).code).toBe('not_enough_space')
    })

    it('is looked at again right before the clone', async () => {
      let asked = 0
      pve.before = ({ path }) => { if (path === '/nodes/pve1/storage' && ++asked === 2) local().avail = GIB }
      expect((await refusal()).code).toBe('not_enough_space')
      expect(asked).toBe(2)
      await nothingDone()
    })

    it.each([
      ['no figure', () => { delete local().avail }],
      ['a storage that does not answer', () => { Object.assign(local(), { active: 0, avail: 0, total: 0 }) }],
    ])('unknown (%s) is no refusal, but is logged', async (_what, change) => {
      change()
      await begun()
      expect(JSON.stringify(vi.mocked(console.error).mock.calls) + JSON.stringify(vi.mocked(console.warn).mock.calls)).toContain('local-lvm')
    })

    it('a disk without a size is no refusal, but is logged', async () => {
      withSource(() => { source.config.scsi1 = 'local-lvm:vm-100-disk-3' })
      await begun()
      expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).toContain('scsi1')
    })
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
    pve.firstDisk = false
    const id = await begun()
    expect(isBuildCopy(copy().config, { id, name: 'win-tpl' })).toBe(false)
    cloneEnds()
    expect(isBuildCopy(copy().config, { id, name: 'win-tpl' })).toBe(true)
  })
})

describe('another version of a template', () => {
  const V1 = 400
  /** The first version, that is ready. */
  const first = (more: Record<string, unknown> = {}) => makeBuild({ id: 'v1', vmid: V1, name: 'win-tpl', step: 'done', stepAt: NOW, createdAt: NOW, system: 'windows', systemName: 'Windows 11', ...more })
  const of = { templateId: 'v1', version: 2, system: 'windows' }
  const next = (more: Record<string, unknown> = {}) => at('boot', { name: 'win-tpl-v2', of, ...more })
  const size = () => [copy().config.cores, copy().config.memory]

  it('has the size asked for before it runs at all, and its cards back at the end', async () => {
    await first()
    const id = await next({ cores: 6, memoryMb: 12_288 })
    expect(size().map(String)).toEqual(['6', '12288'])
    expect(copy().config.net0).toContain('link_down=1')
    sealed()
    for (let i = 0; i < 8; i++) await pass()
    expect(await row(id)).toMatchObject({ step: 'done', version: 2, templateId: 'v1', systemName: 'Windows 11', finishedAt: expect.any(Date) })
    expect(copy().config.net0).not.toContain('link_down')
    expect(JSON.stringify(source)).toBe(before)
    expect(await prismaTest.vdiTemplate.count()).toBe(1)
  })

  it('keeps the size of its source when none is asked for', async () => {
    await first()
    await next()
    expect(size().map(String)).toEqual(['4', '8192'])
  })

  it('fails when its Windows is not of the kind of the others: a server is no desktop', async () => {
    await first()
    m.windowsState.mockResolvedValue({ status: 'ready', edition: 'ServerStandard', build: 26100, domainJoined: false, bitlocker: false })
    const id = await next()
    for (let i = 0; i < 3; i++) await pass()
    expect(await row(id)).toMatchObject({ step: 'error', error: 'build_other_system' })
    expect((await row('v1'))?.step).toBe('done')
  })

  describe('deleted once it was ready', () => {
    const remove = () => prismaTest.vdiTemplateBuild.updateMany({ where: { id: 'v1' }, data: { step: 'deleting' } })
    const inPve = (config: Record<string, unknown> = {}) => pve.add({ vmid: V1, config: { name: 'win-tpl', template: 1, description: 'proxcenter-vdi-build: v1', scsi0: 'local-lvm:base-400-disk-0,size=60G', ...config } })

    it('is destroyed in Proxmox, renamed by hand or not, and its template goes with its last version', async () => {
      await first()
      inPve({ name: 'renamed' })
      await remove()
      for (let i = 0; i < 4; i++) await pass()
      expect(pve.vms.has(V1)).toBe(false)
      expect([await prismaTest.vdiTemplateBuild.count(), await prismaTest.vdiTemplate.count()]).toEqual([0, 0])
    })

    it.each([['another VM', { description: 'by hand' }], ['a clone of it made by hand, with its notes', { template: 0, protection: 1 }]])('leaves the VM that has its number by now: %s', async (_what, config) => {
      await first()
      inPve(config)
      await remove()
      for (let i = 0; i < 4; i++) await pass()
      expect(pve.vms.has(V1)).toBe(true)
      expect(await row('v1')).toBeNull()
    })

    it('serves again when a pool took it meanwhile, or when Proxmox keeps it for clones it knows of', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      await first()
      inPve()
      await prismaTest.vdiPool.create({ data: { id: 'p1', connectionId: 'c1', name: 'p1', templateVmid: V1, templateNode: 'pve1', namePattern: 'x-{n}', minSize: 0, maxSize: 1, spareCount: 0, enabled: false } })
      await remove()
      for (let i = 0; i < 3; i++) await pass()
      expect(await row('v1')).toMatchObject({ step: 'done', error: 'template_in_use' })
      expect(pve.vms.has(V1)).toBe(true)
      await prismaTest.vdiPool.deleteMany({})
      await remove()
      pve.before = c => { if (c.method === 'DELETE') throw Object.assign(new Error('PVE 500: base volume is still in use by linked clones'), { statusCode: 500 }) }
      for (let i = 0; i < 3; i++) await pass()
      expect(await row('v1')).toMatchObject({ step: 'done', error: 'template_delete_refused' })
      expect(pve.vms.has(V1)).toBe(true)
    })
  })
})
