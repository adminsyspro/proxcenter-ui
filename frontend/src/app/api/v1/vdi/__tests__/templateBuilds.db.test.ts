/**
 * roadmap#285: the routes of the template builds: what they accept, what
 * they show, and who sees what. The steps are in lib/vdi/templateBuild.db.test.ts.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { prismaTest, testSchema } from '@/__tests__/setup/prisma-test'
import { callRoute } from '@/__tests__/setup/route-test'
import { makeBuild } from '@/__tests__/setup/vdi-build'

import { access, desktop, grant, NOW, noRights, pool, resetVdi } from './vdiFixtures'

const auditMock = vi.hoisted(() => vi.fn(async (_: any) => 'a'))
const m = vi.hoisted(() => ({ pve: null as any, core: null as null | ((input: any) => any) }))
vi.mock('@/lib/db/prisma', () => ({ prisma: prismaTest, databaseSchema: testSchema }))
vi.mock('@/lib/audit', () => ({ audit: auditMock }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_spec: unknown, h: unknown) => h }))
vi.mock('@/lib/auth/principal', async () => ({ getPrincipal: (await import('./vdiFixtures')).principal }))
vi.mock('@/lib/vdi/guard', async (io) => ({
  ...(await io<typeof import('@/lib/vdi/guard')>()),
  requireVdiManage: async () => (access.denied ? { denied: access.denied } : { denied: null, user: access.user }),
}))
vi.mock('@/lib/proxmox/client', async (io) => ({ ...(await io<typeof import('@/lib/proxmox/client')>()), pveFetch: (...a: [unknown, string, any]) => m.pve.fetch(...a) }))
vi.mock('@/lib/connections/getConnection', async (io) => ({ ...(await io<typeof import('@/lib/connections/getConnection')>()), getConnectionById: async (id: string) => ({ id }) }))
vi.mock('@/lib/cache/guestSetRefresh', () => ({ refreshCachedGuests: async () => {} }))
vi.mock('@/lib/guests/cloneCore', async (io) => {
  const real = await io<typeof import('@/lib/guests/cloneCore')>()
  return { ...real, cloneGuestCore: (input: any) => (m.core ?? real.cloneGuestCore)(input) }
})

const { FakePve } = await import('@/lib/vdi/__tests__/fakePve')
const builds = await import('../template-builds/route')
const oneBuild = await import('../template-builds/[buildId]/route')
const oneTemplate = await import('../templates/[templateId]/route')
const versions = await import('../templates/[templateId]/versions/route')

const body = { connectionId: 'c1', sourceVmid: 100, sourceNode: 'pve1', name: 'win-tpl' }
const RIGHTS = '/access/permissions?path=%2Fnodes%2Fpve1'
const row = (id: string, over: Record<string, unknown> = {}) =>
  makeBuild({ id, vmid: 501, step: 'boot', stepAt: NOW, ...over })
const none = async () => { await prismaTest.vdiPoolUpdate.deleteMany({}); await prismaTest.vdiTemplateBuild.deleteMany({}); await prismaTest.vdiTemplate.deleteMany({}) }
const post = (b: unknown) => callRoute(builds.POST as any, { body: b as any })
const del = (buildId: string) => callRoute(oneBuild.DELETE as any, { method: 'DELETE', params: { buildId } })

beforeEach(async () => {
  await resetVdi()
  await none()
  await noRights()
  await grant(['vdi.manage', 'vm.clone'])
  auditMock.mockClear()
  m.core = null
  m.pve = new FakePve()
  const config = { ostype: 'win11', agent: '1', scsi0: 'local-lvm:vm-100-disk-0,size=60G' }
  m.pve.add({ vmid: 100, config: { ...config, name: 'win-office' } })
  m.pve.add({ vmid: 200, pool: 'vdc-msp-pool', config: { ...config, name: 'msp-win' } })
})

afterAll(none)

describe('POST /api/v1/vdi/template-builds', () => {
  it('starts a build, journals it, and shows no raw row', async () => {
    const res = await post(body)
    expect(res.status).toBe(201)
    const { data } = await res.json()
    expect(data).toEqual({
      id: expect.any(String), templateId: data.id, version: 1, systemName: null, finishedAt: null, connectionId: 'c1', vdcId: null, sourceVmid: 100, sourceNode: 'pve1', vmid: 500, node: 'pve1', name: 'win-tpl', note: null,
      system: null, step: 'copy', stepAt: expect.any(String), error: null, errorDetail: null, createdAt: expect.any(String),
    })
    expect(auditMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      action: 'vdi.template.build', category: 'vdi', resourceType: 'vdi_template_build', resourceId: data.id, resourceName: 'win-tpl',
      details: { phase: 'started', version: 1, connectionId: 'c1', vdcId: null, sourceVmid: 100, vmid: 500, system: 'windows' },
    }))
    expect(await prismaTest.vdiTemplateBuild.count()).toBe(1)
  })

  it.each([[' Office 2024 ', 'Office 2024'], ['  ', null]])('keeps the note %j as %j', async (note, kept) => {
    expect((await post({ ...body, note })).status).toBe(201)
    // It is about the template: that of a version says what is new in it.
    expect((await prismaTest.vdiTemplate.findFirst())?.note).toBe(kept)
    expect((await prismaTest.vdiTemplateBuild.findFirst())?.note).toBeNull()
  })

  it.each([
    [{ ...body, name: 'a name' }], [{ ...body, name: '-x' }], [{ ...body, name: 'x'.repeat(64) }], [{ ...body, sourceVmid: 99 }], [{ ...body, sourceVmid: '100' }],
    [{ ...body, sourceNode: '' }], [{ ...body, storage: 'a b' }], [{ ...body, note: 'x'.repeat(201) }], [{ ...body, extra: 1 }], [{ ...body, system: 'linux' }], [null],
  ])('refuses %j', async b => {
    expect((await post(b)).status).toBe(400)
    expect(m.pve.calls).toEqual([])
  })

  describe('the system of the source, as Proxmox declares it', () => {
    it.each([['l24'], ['l26']])('%s is a Linux from the start, in the row and in the journal', async ostype => {
      m.pve.vms.get(100).config.ostype = ostype
      const res = await post(body)
      expect(res.status).toBe(201)
      expect((await res.json()).data).toMatchObject({ step: 'copy', system: 'linux' })
      expect((await prismaTest.vdiTemplateBuild.findFirst())?.system).toBe('linux')
      expect(auditMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ details: expect.objectContaining({ phase: 'started', system: 'linux' }) }))
    })

    it.each([['other'], ['solaris'], [undefined]])('%s is refused, and nothing is copied', async ostype => {
      m.pve.vms.get(100).config.ostype = ostype
      const res = await post(body)
      expect([res.status, await res.json()]).toEqual([400, { error: 'source_unsupported_system' }])
      expect(m.pve.writes()).toEqual([])
      expect(await prismaTest.vdiTemplateBuild.count()).toBe(0)
    })
  })

  // Without it Proxmox shows our token its own tasks only: a copy that somebody starts by hand would not be seen.
  describe.each([['win11'], ['l26']])('the right of our token to see the tasks of the node (%s)', ostype => {
    beforeEach(() => { m.pve.vms.get(100).config.ostype = ostype })
    const nothingDone = async () => {
      expect(m.pve.writes()).toEqual([])
      expect(await prismaTest.vdiTemplateBuild.count()).toBe(0)
      expect(auditMock).not.toHaveBeenCalled()
    }
    const said = async (b: unknown = body) => { const r = await post(b); return [r.status, await r.json()] }

    it.each<[string, Record<string, Record<string, number>>]>([
      ['no privilege at all', {}],
      ['others only', { '/': { 'VM.Audit': 1, 'VM.Clone': 1, 'Datastore.Audit': 1 } }],
      ['on / alone, not under it', { '/': { 'Sys.Audit': 0 } }],
      ['on /nodes alone, not under it', { '/nodes': { 'Sys.Audit': 0 } }],
      ['on another node', { '/nodes/pve2': { 'Sys.Audit': 1 } }],
      ['on /, taken back on the node', { '/': { 'Sys.Audit': 1 }, '/nodes/pve1': {} }],
      ['on /, others only on the node', { '/': { 'Sys.Audit': 1 }, '/nodes/pve1': { 'Sys.PowerMgmt': 1 } }],
    ])('is missing: %s', async (_what, permissions) => {
      m.pve.permissions = permissions
      expect(await said()).toEqual([400, { error: 'connection_no_audit' }])
      await nothingDone()
    })

    it.each<[string, Record<string, Record<string, number>>]>([
      // root@pam and its token without privilege separation: everything, everywhere.
      ['root', Object.fromEntries(['/', '/nodes', '/nodes/pve1'].map(p => [p, { 'Sys.Audit': 1, 'Sys.Modify': 1, 'VM.Clone': 1 }]))],
      ['on /, and under it', { '/': { 'Sys.Audit': 1 } }],
      ['on /nodes, and under it', { '/nodes': { 'Sys.Audit': 1 } }],
      ['on the node alone', { '/nodes/pve1': { 'Sys.Audit': 0 } }],
      ['on the node, not on /', { '/': { 'VM.Audit': 1 }, '/nodes/pve1': { 'Sys.Audit': 1 } }],
    ])('is there: %s', async (_what, permissions) => {
      m.pve.permissions = permissions
      expect((await post(body)).status).toBe(201)
    })

    it.each([[null], [undefined], [''], ['no'], [[]], [[{ '/nodes/pve1': { 'Sys.Audit': 1 } }]]])('is not taken for granted from the answer %j', async answer => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const { fetch } = m.pve
      m.pve.fetch = async (...a: [unknown, string, any]) => { const real = await fetch(...a); return a[1] === RIGHTS ? answer : real }
      expect(await said()).toEqual([503, { error: 'inventory_unavailable' }])
      await nothingDone()
      vi.restoreAllMocks()
    })

    it.each([['ECONNREFUSED'], ['PVE 403 /access/permissions: Permission check failed']])('nor when it cannot be read: %s', async text => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      m.pve.before = ({ path }: { path: string }) => { if (path === RIGHTS) throw new Error(text) }
      expect(await said()).toEqual([503, { error: 'inventory_unavailable' }])
      await nothingDone()
      vi.restoreAllMocks()
    })

    it('is asked for the node of the source', async () => {
      m.pve.permissions = { '/nodes/pve1': { 'Sys.Audit': 1 } }
      m.pve.add({ vmid: 102, node: 'pve2', config: { ...m.pve.vms.get(100).config, name: 'win-two' } })
      expect(await said({ ...body, sourceVmid: 102, sourceNode: 'pve2' })).toEqual([400, { error: 'connection_no_audit' }])
      await nothingDone()
    })

    it('says nothing of a VM out of reach: neither one that does not exist, nor one on another node, nor a desktop of another tenant', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      m.pve.permissions = {}
      await pool({ tenantId: 'msp', vdcId: 'vdc-msp' })
      await desktop('d1', 200, 'ready')
      for (const b of [{ ...body, sourceVmid: 999 }, { ...body, sourceNode: 'pve2' }, { ...body, sourceVmid: 200 }]) {
        m.pve.calls = []
        expect(await said(b)).toEqual([404, { error: 'not_found' }])
        expect(m.pve.calls.map((c: { path: string }) => c.path)).toEqual(['/cluster/resources?type=vm'])
      }
      await nothingDone()
      vi.restoreAllMocks()
    })
  })

  // Each kind is in lib/vdi/hostAccess.test.ts.
  describe.each([['win11'], ['l26']])('a source (%s) that reaches its host', ostype => {
    beforeEach(() => { m.pve.vms.get(100).config.ostype = ostype })
    const DISK = '-drive file=/mnt/ds1/web.vmdk,format=vmdk,if=none,id=d0'
    const refused = async () => {
      const res = await post(body)
      expect([res.status, await res.json()]).toEqual([400, { error: 'source_host_access' }])
      expect(m.pve.writes()).toEqual([])
      expect(await prismaTest.vdiTemplateBuild.count()).toBe(0)
      expect(auditMock).not.toHaveBeenCalled()
    }

    it.each([[{ virtiofs0: 'dirid=share' }], [{ args: DISK }], [{ hostpci0: 'mapping=nvme' }], [{ usb0: 'host=0951:1666' }], [{ serial0: '/dev/ttyS0' }]])('is refused: %j', async config => {
      Object.assign(m.pve.vms.get(100).config, config)
      await refused()
      // Before anything is asked of its disks, and its row made.
      expect(m.pve.calls.map((c: { path: string }) => c.path)).toEqual(['/cluster/resources?type=vm', RIGHTS, '/nodes/pve1/qemu/100/config'])
    })

    it.each([['virtiofs0', 'dirid=share'], ['args', DISK], ['hostpci0', 'mapping=nvme']])('is refused when only what Proxmox would copy still has %s: its removal waits for the next start', async (key, value) => {
      m.pve.before = ({ path }: { path: string }) => { if (path.endsWith('/qemu/100/config?current=1')) m.pve.vms.get(100).config[key] = value }
      await refused()
    })

    it('is taken with a virtual GPU, a SPICE port and ordinary arguments', async () => {
      Object.assign(m.pve.vms.get(100).config, { args: '-cpu host,+vmx -no-hpet', hostpci0: 'mapping=a40-vgpu,mdev=nvidia-63', usb0: 'spice', serial0: 'socket' })
      expect((await post(body)).status).toBe(201)
    })
  })

  describe('from a desktop of a pool', () => {
    const said = async (b: unknown = body) => { const r = await post(b); return [r.status, (await r.json()).error] }
    const nothingDone = async () => {
      expect(m.pve.writes()).toEqual([])
      expect(await prismaTest.vdiTemplateBuild.count()).toBe(0)
      expect(auditMock).not.toHaveBeenCalled()
    }
    const session = (desktopId: string) => prismaTest.vdiSession.create({ data: { id: 's1', desktopId, vdiUserId: 'alice', protocol: 'rdp', startedAt: NOW, endedAt: NOW } })

    describe.each([['win11'], ['l26']])('%s', ostype => {
      beforeEach(async () => {
        m.pve.vms.get(100).config.ostype = ostype
        await pool()
      })

      it.each<[string, string, Record<string, unknown>]>([
        ['is assigned', 'assigned', { assignedVdiUserId: 'alice' }],
        ['is in use', 'in_use', { assignedVdiUserId: 'alice' }],
        ['is in error under its user', 'error', { assignedVdiUserId: 'alice' }],
        ['was assigned to a user deleted since', 'assigned', {}],
        ['had an account made in it', 'ready', { windowsAccount: 'alice' }],
        ['may have one, the password being drawn', 'ready', { windowsPasswordEnc: 'x' }],
        ['let a domain account in', 'ready', { windowsAccountSid: 'S-1-5-21-1-2-3-1104' }],
        ['had a session', 'ready', { lastSessionEndAt: NOW }],
        ['is being destroyed', 'deleting', {}],
      ])('refuses one that %s', async (_what, state, over) => {
        await desktop('d1', 100, state, over)
        expect(await said()).toEqual([409, 'source_is_desktop'])
        await nothingDone()
      })

      it('refuses one whose only trace is a session', async () => {
        await desktop('d1', 100)
        await session('d1')
        expect(await said()).toEqual([409, 'source_is_desktop'])
        await nothingDone()
      })

      it('says so of one that is on too, rather than to turn it off', async () => {
        m.pve.vms.get(100).status = 'running'
        await desktop('d1', 100, 'in_use', { assignedVdiUserId: 'alice' })
        expect(await said()).toEqual([409, 'source_is_desktop'])
      })

      it('takes one nobody ever had', async () => {
        await desktop('d1', 100, 'ready', { rdpCertFingerprint: 'ab', machineSid: 'S-1-5-21-1-2-3' })
        await desktop('d2', 101, 'assigned', { assignedVdiUserId: 'alice' })
        expect((await post(body)).status).toBe(201)
      })

      it('refuses one a user gets between the checks and the copy', async () => {
        await desktop('d1', 100)
        let asked = 0
        m.pve.after = async ({ path }: { path: string }) => {
          if (path !== '/nodes/pve1/qemu/100/status/current' || ++asked !== 2) return
          await prismaTest.vdiDesktop.update({ where: { id: 'd1' }, data: { state: 'assigned', assignedVdiUserId: 'alice' } })
        }
        expect(await said()).toEqual([409, 'source_is_desktop'])
        expect(asked).toBe(2)
        await nothingDone()
      })
    })

    it.each([
      ['Proxmox no longer says if the source is off', () => { throw new Error('ECONNRESET') }],
      ['its desktop can no longer be read', () => { vi.spyOn(prismaTest.vdiDesktop, 'findMany').mockRejectedValueOnce(new Error('connection lost')) }],
    ])('answers 503 when, right before the copy, %s: nothing was asked, nothing stays', async (_what, fail) => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      let asked = 0
      m.pve.after = ({ path }: { path: string }) => { if (path === '/nodes/pve1/qemu/100/status/current' && ++asked === 2) fail() }
      expect(await said()).toEqual([503, 'inventory_unavailable'])
      expect(asked).toBe(2)
      await nothingDone()
      vi.restoreAllMocks()
    })

    it('refuses any server of applications', async () => {
      await pool({ type: 'apps' })
      await desktop('d1', 100)
      expect(await said()).toEqual([409, 'source_is_desktop'])
      await nothingDone()
    })

    it('is told by its connection too: the same VMID elsewhere is another VM', async () => {
      await prismaTest.$transaction([
        prismaTest.connection.create({ data: { id: 'c-other', name: 'PVE-OTHER', type: 'pve', baseUrl: 'https://pve:8006', apiTokenEnc: 'x' } }),
        prismaTest.providerConnection.create({ data: { connectionId: 'c-other' } }),
      ])
      try {
        await pool({ connectionId: 'c-other' })
        await desktop('d1', 100, 'assigned', { assignedVdiUserId: 'alice' })
        expect((await post(body)).status).toBe(201)
      } finally {
        await prismaTest.$transaction([
          prismaTest.providerConnection.deleteMany({ where: { connectionId: 'c-other' } }),
          prismaTest.connection.deleteMany({ where: { id: 'c-other' } }),
        ])
      }
    })

    it.each<[string, string, Record<string, unknown>]>([
      ['assigned', 'assigned', { assignedVdiUserId: 'mspuser' }],
      ['free', 'ready', {}],
    ])('of another tenant is not found, %s or not, on or off', async (_what, state, over) => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      await pool({ tenantId: 'msp', vdcId: 'vdc-msp' })
      await desktop('d1', 200, state, over)
      const asked: string[][] = []
      for (const status of ['stopped', 'running']) {
        m.pve.vms.get(200).status = status
        m.pve.calls = []
        expect(await said({ ...body, sourceVmid: 200 })).toEqual([404, 'not_found'])
        asked.push(m.pve.calls.map((c: { path: string }) => c.path))
      }
      // As for a VM that does not exist: nothing more is asked of it.
      expect(asked).toEqual([['/cluster/resources?type=vm'], ['/cluster/resources?type=vm']])
      await nothingDone()
      // The log says which one: the provider reads it.
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/VM 200 on connection c1 .*desktop d1 /))
      vi.restoreAllMocks()
    })
  })

  describe('proves right before the clone that the VMID is still the VM of the first look', () => {
    const CURRENT = '/nodes/pve1/qemu/200/config?current=1'
    const theirs = { ostype: 'win11', agent: '1', scsi0: 'local-lvm:vm-200-disk-0,size=60G', name: 'msp-win' }
    let cloned: number
    const asked = async () => {
      const r = await post(access.user.tenantId === 'msp' ? { ...body, vdcId: 'vdc-msp', sourceVmid: 200 } : { ...body, sourceVmid: 200 })
      return [r.status, (await r.json()).error]
    }
    const nothingDone = async () => {
      expect(cloned).toBe(0)
      expect(m.pve.writes()).toEqual([])
      expect(await prismaTest.vdiTemplateBuild.count()).toBe(0)
      expect(auditMock).not.toHaveBeenCalled()
    }
    const meanwhile = (change: () => void) => { m.pve.before = ({ path }: { path: string }) => { if (path === '/nodes/pve1/qemu/200/status/current' && m.pve.calls.filter((c: { path: string }) => c.path === path).length === 2) change() } }
    beforeEach(() => {
      cloned = 0
      m.core = () => { cloned++; return { ok: true, upid: 'UPID:pve1:1:1:1:qmclone:200:root@pam:', result: null } }
    })
    const asTenant = async () => {
      access.user = { id: 'mspadmin', tenantId: 'msp' }
      await noRights()
      await grant(['vdi.manage', 'vm.clone'])
    }

    it.each<[string, Record<string, unknown>]>([
      ['of another tenant', { pool: 'vdc-other-pool', config: { name: 'payroll', ostype: 'win11' } }],
      ['that is on', { pool: 'vdc-other-pool', status: 'running', config: { name: 'payroll', ostype: 'win11' } }],
      ['that reaches its host', { pool: 'vdc-other-pool', config: { ...theirs, hostpci0: 'mapping=nvme' } }],
      ['of the same vDC, with the same settings', { pool: 'vdc-msp-pool', config: theirs }],
    ])('and not another one %s that took it: not found, and nothing said of it', async (_what, vm) => {
      await asTenant()
      meanwhile(() => { m.pve.vms.delete(200); m.pve.add({ vmid: 200, ...vm }) })
      expect(await asked()).toEqual([404, 'not_found'])
      await nothingDone()
    })

    it('for the provider too', async () => {
      meanwhile(() => { m.pve.add({ vmid: 200, config: { name: 'payroll', ostype: 'win11' } }) })
      expect(await asked()).toEqual([404, 'not_found'])
      await nothingDone()
    })

    it('nor one that left the vDC since', async () => {
      await asTenant()
      meanwhile(() => { m.pve.vms.get(200).pool = 'vdc-other-pool' })
      expect(await asked()).toEqual([404, 'not_found'])
      await nothingDone()
    })

    it.each([['the first'], ['the second'], ['neither']])('a config without a digest proves nothing (%s has one)', async which => {
      const { fetch } = m.pve
      m.pve.fetch = async (...a: [unknown, string, any]) => {
        const answer = await fetch(...a)
        if (a[1].includes('/qemu/200/config') && (which === 'neither' || (a[1] === CURRENT) === (which === 'the first'))) delete answer.digest
        return answer
      }
      expect(await asked()).toEqual([404, 'not_found'])
      await nothingDone()
    })

    it('is the same with changes that wait for its next start: the digest is that of its file', async () => {
      await asTenant()
      m.pve.vms.get(200).pending = { memory: '4096' }
      expect((await asked())[0]).toBe(201)
      expect(cloned).toBe(1)
    })

    it('says 503 when the pools cannot be read again', async () => {
      await asTenant()
      vi.spyOn(console, 'error').mockImplementation(() => {})
      let lists = 0
      m.pve.before = ({ path }: { path: string }) => { if (path.startsWith('/cluster/resources') && ++lists === 2) throw new Error('ECONNREFUSED') }
      expect(await asked()).toEqual([503, 'inventory_unavailable'])
      await nothingDone()
      vi.restoreAllMocks()
    })
  })

  it('gives the refusal of the source as a bare code', async () => {
    m.pve.vms.get(100).status = 'running'
    const res = await post(body)
    expect([res.status, await res.json()]).toEqual([409, { error: 'source_running' }])
    expect(auditMock).not.toHaveBeenCalled()
  })

  it('gives the quota refusal of the clone with its figures, and keeps nothing', async () => {
    m.core = () => ({ ok: false, response: Response.json({ error: 'Quota exceeded', violations: ['VMs: 6/6 used'], currentUsage: { x: 1 } }, { status: 409 }) })
    const res = await post(body)
    expect([res.status, await res.json()]).toEqual([409, { error: 'quota_exceeded', violations: ['VMs: 6/6 used'] }])
    expect(await prismaTest.vdiTemplateBuild.count()).toBe(0)
  })

  it('answers 503 when Proxmox does not', async () => {
    m.pve.before = () => { throw new Error('ECONNREFUSED') }
    const res = await post(body)
    expect([res.status, await res.json()]).toEqual([503, { error: 'inventory_unavailable' }])
  })

  describe('asks for the right of a clone on that very source', () => {
    beforeEach(() => { m.pve.add({ vmid: 101, config: { ...m.pve.vms.get(100).config, name: 'win-hr' } }) })
    const said = async (b: unknown) => { const r = await post(b); return [r.status, await r.json()] }
    const refused = async (b: unknown = body) => {
      expect(await said(b)).toEqual([404, { error: 'not_found' }])
      expect(m.pve.calls).toEqual([])
      expect(await prismaTest.vdiTemplateBuild.count()).toBe(0)
      expect(auditMock).not.toHaveBeenCalled()
    }

    it('vdi.manage everywhere does not clone', async () => {
      await noRights()
      await grant(['vdi.manage'])
      await refused()
    })

    it('nor does vm.clone on another VM; the answer is the one of a VM that does not exist', async () => {
      await noRights()
      await grant(['vdi.manage'])
      await grant(['vm.clone'], 'vm', 'c1:pve1:qemu:101')
      await refused()
      await refused({ ...body, sourceVmid: 999 })
      expect((await post({ ...body, sourceVmid: 101 })).status).toBe(201)
    })
  })

  describe('for a tenant renting a vDC', () => {
    beforeEach(async () => {
      access.user = { id: 'mspadmin', tenantId: 'msp' }
      await noRights()
      await grant(['vdi.manage', 'vm.clone'])
    })

    it('only from a VM of its own vDC, cloned as this tenant', async () => {
      let cloned: any
      m.core = input => { cloned = input; return { ok: true, upid: 'UPID:pve1:1:1:1:qmclone:200:root@pam:', result: null } }
      const said = async (b: unknown) => { const r = await post(b); return [r.status, (await r.json()).error] }
      expect(await said({ ...body, sourceVmid: 200 })).toEqual([400, 'vdc_required'])
      expect(await said({ ...body, vdcId: 'vdc-msp' })).toEqual([404, 'not_found'])
      expect(await said({ ...body, vdcId: 'other' })).toEqual([404, 'not_found'])
      expect(cloned).toBeUndefined()
      const res = await post({ ...body, vdcId: 'vdc-msp', sourceVmid: 200 })
      expect(res.status).toBe(201)
      expect((await res.json()).data).toMatchObject({ vdcId: 'vdc-msp', sourceVmid: 200 })
      expect(cloned).toMatchObject({ tenantId: 'msp', connectionId: 'c1', node: 'pve1', vmid: '200', body: { full: true, name: 'win-tpl' } })
    })

    it('a connection without the right to see the tasks is said for a VM of its vDC alone', async () => {
      m.pve.permissions = {}
      const said = async (b: unknown) => { const r = await post(b); return [r.status, (await r.json()).error] }
      expect(await said({ ...body, vdcId: 'vdc-msp' })).toEqual([404, 'not_found'])
      expect(await said({ ...body, vdcId: 'vdc-msp', sourceVmid: 200 })).toEqual([400, 'connection_no_audit'])
      expect(await prismaTest.vdiTemplateBuild.count()).toBe(0)
    })

    it('a VM of its own vDC that is on record as a desktop of another tenant is not found, and not read', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      await pool()
      await desktop('d1', 200, 'assigned', { assignedVdiUserId: 'alice' })
      const res = await post({ ...body, vdcId: 'vdc-msp', sourceVmid: 200 })
      expect([res.status, await res.json()]).toEqual([404, { error: 'not_found' }])
      expect(m.pve.calls.map((c: { path: string }) => c.path)).toEqual(['/cluster/resources?type=vm'])
      expect(await prismaTest.vdiTemplateBuild.count()).toBe(0)
      vi.restoreAllMocks()
    })

    it('a name taken outside its vDC is not said to be', async () => {
      m.core = () => ({ ok: true, upid: 'UPID:pve1:1:1:1:qmclone:200:root@pam:', result: null })
      expect((await post({ ...body, vdcId: 'vdc-msp', sourceVmid: 200, name: 'win-office' })).status).toBe(201)
      expect((await (await post({ ...body, vdcId: 'vdc-msp', sourceVmid: 200, name: 'msp-win' })).json()).error).toBe('name_taken')
    })

    it('a storage outside its vDC is refused like one that does not exist', async () => {
      for (const storage of ['thick', 'local-lvm', 'nope']) {
        expect((await (await post({ ...body, vdcId: 'vdc-msp', sourceVmid: 200, storage })).json()).error).toBe('storage_not_allowed')
      }
    })
  })
})

describe('DELETE', () => {
  beforeEach(() => grant(['vm.delete']))

  it('touches the builds of the caller tenant only', async () => {
    await row('theirs', { tenantId: 'msp' })
    expect((await del('theirs')).status).toBe(404)
    expect((await prismaTest.vdiTemplateBuild.findUnique({ where: { id: 'theirs' } }))?.step).toBe('boot')
  })

  it.each([['copy'], ['boot'], ['wait_off'], ['stop'], ['convert'], ['error'], ['done']])('DELETE in %s hands the copy to the reconciler', async step => {
    await row('b1', { step })
    const res = await del('b1')
    expect([res.status, await res.json()]).toEqual([202, { data: { id: 'b1', deleting: true } }])
    expect((await prismaTest.vdiTemplateBuild.findUnique({ where: { id: 'b1' } }))?.step).toBe('deleting')
    expect(auditMock).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: 'vdi.template.build_delete', resourceId: 'b1', details: { step, vmid: 501, version: 1 } }))
    // Again: nothing new.
    expect((await del('b1')).status).toBe(202)
    expect(auditMock).toHaveBeenCalledTimes(1)
    expect(m.pve.writes()).toEqual([])
  })

  describe('DELETE of a failed build whose VMID a pool clones', () => {
    const pool = () => prismaTest.vdiPool.create({ data: { id: 'pt', connectionId: 'c1', name: 'pt', templateVmid: 501, templateNode: 'pve1', namePattern: 'x-{n}', minSize: 0, maxSize: 1, spareCount: 0 } })
    const step = async () => (await prismaTest.vdiTemplateBuild.findUnique({ where: { id: 'b1' } }))?.step
    const copy = (config: Record<string, unknown> = {}) => m.pve.add({ vmid: 501, config: { name: 'b1', description: 'proxcenter-vdi-build: b1', template: 1, ...config } })

    it('is refused when its copy is that template', async () => {
      await row('b1', { step: 'error', error: 'build_convert_failed' })
      await pool()
      copy()
      const res = await del('b1')
      expect([res.status, await res.json()]).toEqual([409, { error: 'template_in_use' }])
      expect(await step()).toBe('error')
      expect(auditMock).not.toHaveBeenCalled()
      expect(m.pve.writes()).toEqual([])
    })

    it.each([
      ['its copy is no template', () => copy({ template: 0 })],
      ['another VM is there', () => copy({ name: 'win-crm', description: '' })],
      ['nothing is there', () => {}],
      // The reconciler looks again before it destroys anything.
      ['Proxmox does not answer', () => { m.pve.before = () => { throw new Error('ECONNREFUSED') } }],
    ])('goes on when %s', async (_what, prepare) => {
      await row('b1', { step: 'error', error: 'build_convert_failed' })
      await pool()
      prepare()
      expect((await del('b1')).status).toBe(202)
      expect(await step()).toBe('deleting')
    })
  })

  it('asks for the right to delete that VM once it is ready, and not before', async () => {
    await row('b1', { step: 'done' })
    await row('b2', { step: 'boot' })
    m.pve.add({ vmid: 501, node: 'pve2', config: { name: 'b1', description: 'proxcenter-vdi-build: b1', template: 1 } })
    await noRights()
    const refused = async () => {
      const res = await del('b1')
      expect([res.status, await res.json()]).toEqual([403, { error: 'template_delete_forbidden' }])
      expect((await prismaTest.vdiTemplateBuild.findUnique({ where: { id: 'b1' } }))?.step).toBe('done')
    }
    await refused()
    expect((await del('b2')).status).toBe(202)
    // Where it was made is not where it is.
    await grant(['vm.delete'], 'vm', 'c1:pve1:qemu:501')
    await refused()
    await grant(['vm.delete'], 'vm', 'c1:pve2:qemu:501')
    expect((await del('b1')).status).toBe(202)
  })

  it('asks for no right on a VM that is gone, or that is somebody else\'s by now', async () => {
    await noRights()
    await row('b1', { step: 'done' })
    expect((await del('b1')).status).toBe(202)
    await row('b2', { step: 'done', vmid: 502 })
    m.pve.add({ vmid: 502, config: { name: 'crm', description: '', template: 0 } })
    expect((await del('b2')).status).toBe(202)
  })

  it('leaves a finished version that anything uses, but not an older one of the same number', async () => {
    await row('old', { step: 'done', createdAt: new Date('2026-01-01T00:00:00Z') })
    await row('b1', { step: 'done' })
    const refused = async () => { const res = await del('b1'); expect([res.status, await res.json()]).toEqual([409, { error: 'template_in_use' }]) }
    await pool({ templateVmid: 501 })
    await refused()
    // The pool went on to another version: a desktop somebody has still reads its disks.
    await prismaTest.vdiPool.updateMany({ data: { templateVmid: 502 } })
    await prismaTest.vdiDesktop.create({ data: { id: 'd1', poolId: 'p1', vmid: 601, node: 'pve1', name: 'x-1', state: 'assigned', templateVmid: 501 } })
    await refused()
    await prismaTest.vdiDesktop.deleteMany({})
    await prismaTest.vdiPoolUpdate.create({ data: { id: 'u1', poolId: 'p1', buildId: 'b1', version: 1, fromVmid: 502, startAt: NOW, createdBy: 'admin' } })
    await refused()
    await prismaTest.vdiPoolUpdate.updateMany({ data: { state: 'cancelled' } })
    expect((await del('old')).status).toBe(202)
    expect((await del('b1')).status).toBe(202)
    expect(m.pve.writes()).toEqual([])
  })

  it('DELETE of a template hands all its versions to the reconciler, or none', async () => {
    const delAll = (templateId: string) => callRoute(oneTemplate.DELETE as any, { method: 'DELETE', params: { templateId } })
    const steps = async () => (await prismaTest.vdiTemplateBuild.findMany({ orderBy: { version: 'asc' } })).map(b => b.step)
    await row('b1', { step: 'done' })
    await row('b2', { templateId: 'b1', version: 2, vmid: 502, step: 'done' })
    await row('b3', { templateId: 'b1', version: 3, vmid: 503, step: 'boot' })
    await pool({ templateVmid: 502 })
    expect((await delAll('b1')).status).toBe(409)
    expect(await steps()).toEqual(['done', 'done', 'boot'])
    await prismaTest.vdiPool.deleteMany({})
    access.user = { id: 'mspadmin', tenantId: 'msp' }
    expect((await delAll('b1')).status).toBe(404)
    access.user = { id: 'admin', tenantId: 'default' }
    const res = await delAll('b1')
    expect([res.status, await res.json()]).toEqual([202, { data: { id: 'b1', deleting: true } }])
    expect(await steps()).toEqual(['deleting', 'deleting', 'deleting'])
    expect(auditMock).toHaveBeenCalledTimes(3)
  })

  it('ask for the right', async () => {
    access.denied = Response.json({ error: 'forbidden' }, { status: 403 })
    await row('b1')
    expect([(await post(body)).status, (await del('b1')).status]).toEqual([403, 403])
    expect((await prismaTest.vdiTemplateBuild.findUnique({ where: { id: 'b1' } }))?.step).toBe('boot')
  })
})

describe('POST /api/v1/vdi/templates/[templateId]/versions', () => {
  const next = async (b: unknown = { sourceVmid: 100, sourceNode: 'pve1' }, templateId = 'b1') => {
    const res = await callRoute(versions.POST as any, { params: { templateId }, body: b as any })
    return [res.status, await res.json()]
  }
  const all = () => prismaTest.vdiTemplateBuild.findMany({ orderBy: { version: 'asc' } })
  beforeEach(async () => { await row('b1', { step: 'done', templateName: 'win-tpl', name: 'win-tpl', system: 'windows' }) })

  it('prepares the next one beside those there are, under a name of its own', async () => {
    expect(await next({ sourceVmid: 100, sourceNode: 'pve1', note: 'July updates', cores: 6, memoryMb: 8192 })).toMatchObject([201, { data: { templateId: 'b1', version: 2, name: 'win-tpl-v2', note: 'July updates', step: 'copy' } }])
    expect((await all()).map(b => [b.version, b.step, b.templateId])).toEqual([[1, 'done', 'b1'], [2, 'copy', 'b1']])
    expect(await prismaTest.vdiTemplate.count()).toBe(1)
    expect((await prismaTest.vdiTemplate.findUnique({ where: { id: 'b1' } }))?.note).toBeNull()
    expect(auditMock).toHaveBeenCalledWith(expect.objectContaining({ action: 'vdi.template.build', details: expect.objectContaining({ version: 2, sourceVmid: 100 }) }))
  })

  it('is one at a time, also after one that failed', async () => {
    await next()
    expect(await next()).toEqual([409, { error: 'version_in_progress' }])
    await prismaTest.vdiTemplateBuild.updateMany({ where: { version: 2 }, data: { step: 'error', error: 'build_boot_timeout' } })
    expect(await next()).toEqual([409, { error: 'version_in_progress' }])
    expect(await all()).toHaveLength(2)
  })

  it('refuses a source of another system, and keeps nothing', async () => {
    m.pve.add({ vmid: 101, config: { ostype: 'l26', agent: '1', name: 'debian', scsi0: 'local-lvm:vm-101-disk-0,size=60G' } })
    expect(await next({ sourceVmid: 101, sourceNode: 'pve1' })).toEqual([400, { error: 'version_other_system' }])
    expect(await all()).toHaveLength(1)
  })

  it('asks for the right to clone that very source, and shows no template of another tenant', async () => {
    await noRights()
    await grant(['vdi.manage'])
    expect(await next()).toEqual([404, { error: 'not_found' }])
    await grant(['vm.clone'])
    await row('theirs', { tenantId: 'msp', vdcId: 'vdc-msp', step: 'done', vmid: 509 })
    expect(await next(undefined, 'theirs')).toEqual([404, { error: 'not_found' }])
    access.denied = Response.json({ error: 'forbidden' }, { status: 403 })
    expect((await next())[0]).toBe(403)
    expect(m.pve.writes()).toEqual([])
  })

  it.each([[{}], [{ sourceVmid: 100 }], [{ sourceVmid: 100, sourceNode: 'pve1', name: 'other' }], [{ sourceVmid: 100, sourceNode: 'pve1', cores: 0 }], [null]])('refuses %j', async b => {
    expect(await next(b)).toMatchObject([400, { error: 'invalid_input' }])
  })
})
