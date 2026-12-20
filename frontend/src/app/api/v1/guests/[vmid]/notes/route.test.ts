import { describe, it, expect, vi, beforeEach } from 'vitest'

// The API token guard is covered by routeGuard.test.ts and writeContract.test.ts:
// pass-through so this file keeps testing the handler, as for a session caller.
// The vDC guest guard (lib/vdc/guestGuard.ts) has its own tests: pass-through
// here, as for a provider session.
vi.mock('@/lib/vdc/guestGuard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/vdc/guestGuard')>()),
  guardSessionGuest: async () => null,
}))
vi.mock('@/lib/api-tokens/routeGuard', () => ({
  withPublicApiGuard: (_entryId: string, handler: any) => handler,
}))

import { callRoute, readJson } from '@/__tests__/setup/route-test'

vi.mock('@/lib/connections/getConnection', () => ({
  getConnectionById: vi.fn<(id: string) => Promise<any>>(),
}))

vi.mock('@/lib/proxmox/client', async (importOriginal) => ({
  PveApplicationError: (await importOriginal<typeof import('@/lib/proxmox/client')>()).PveApplicationError,
  pveFetch: vi.fn<(...args: any[]) => Promise<any>>(),
}))

// Permission granted by default: this file covers the route's behaviour, the
// guard itself (denial, ordering) is covered in guestRoutesGuard.test.ts.
vi.mock('@/lib/rbac', () => ({
  checkPermission: vi.fn(async () => null),
  buildVmResourceId: (connId: string, node: string, type: string, vmid: string) =>
    `${connId}:${node}:${type}:${vmid}`,
  PERMISSIONS: { VM_VIEW: 'vm.view', VM_CONFIG: 'vm.config', VM_NOTES_SECURE: 'vm.notes.secure' },
}))

const principalMock = vi.fn()
vi.mock('@/lib/auth/principal', () => ({ getPrincipal: () => principalMock() }))

// Whether the block is sealed with the tenant's current key: its own tests are in currentKey.test.ts.
const currentKeyMock = vi.fn()
vi.mock('@/lib/secureNotes/currentKey', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/secureNotes/currentKey')>()),
  sealedWithCurrentKey: (...a: any[]) => currentKeyMock(...a),
}))

import { GET, PUT } from './route'
import { getConnectionById } from '@/lib/connections/getConnection'
import { pveFetch, PveApplicationError } from '@/lib/proxmox/client'
import { checkPermission } from '@/lib/rbac'

const getConnectionByIdMock = getConnectionById as any
const pveFetchMock = pveFetch as any

const VM_KEY = 'conn-1:qemu:pve-node-01:101'

const checkPermissionMock = checkPermission as any

const BLOCK = '<!-- pxc-secure:v1:0123456789abcdef:AAAAAAAAAAAAAAAAAAAAAA:210000:BBBBBBBBBBBBBBBB:Q2lwaGVydGV4dA -->'
const BLOCK2 = '<!-- pxc-secure:v1:0123456789abcdef:AAAAAAAAAAAAAAAAAAAAAA:210000:CCCCCCCCCCCCCCCC:bmV3Y2lwaGVy -->'
// Shaped like a block, but its iteration count is below the floor: it does not parse.
const DECOY = '<!-- pxc-secure:v1:0000000000000000:AAAAAAAAAAAAAAAAAAAAAA:000001:AAAAAAAAAAAAAAAA:AA -->'
const forbidden = () => new Response(JSON.stringify({ error: 'denied' }), { status: 403 })
const denySecure = () => checkPermissionMock.mockImplementation(async (p: string) => (p === 'vm.notes.secure' ? forbidden() : null))

/** The description written to PVE by the last PUT, decoded. */
function writtenDescription(): string | null {
  const put = pveFetchMock.mock.calls.find((c: any[]) => c[2]?.method === 'PUT')
  return put ? new URLSearchParams(put[2].body).get('description') : null
}

beforeEach(() => {
  vi.clearAllMocks()
  getConnectionByIdMock.mockResolvedValue({ id: 'conn-1' })
  principalMock.mockResolvedValue({ ok: true, principal: { kind: 'session', userId: 'u1', tenantId: 'default' } })
  checkPermissionMock.mockImplementation(async () => null)
  currentKeyMock.mockResolvedValue(true)
})

describe('GET /api/v1/guests/[vmid]/notes', () => {
  it('still finds the block behind a lookalike planted before it, and never hands it out as public notes', async () => {
    checkPermissionMock.mockImplementation(async (p: string) => (p === 'vm.notes.secure' ? forbidden() : null))
    pveFetchMock.mockResolvedValue({ description: `${DECOY}\n\n${BLOCK}` })
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: VM_KEY }) })
    const data = (await readJson<any>(res)).data
    expect(data.hasSecret).toBe(true)
    expect(data.secret).toBeNull()
    expect(data.content).not.toContain(BLOCK)
  })

  it('returns the VM description as content', async () => {
    pveFetchMock.mockResolvedValue({ description: 'hello notes' })
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: VM_KEY }) })
    expect(res.status).toBe(200)
    const body = await readJson<any>(res)
    expect(body.data.content).toBe('hello notes')
    expect(pveFetchMock).toHaveBeenCalledWith(
      { id: 'conn-1' },
      '/nodes/pve-node-01/qemu/101/config',
    )
  })

  it('returns empty string when no description', async () => {
    pveFetchMock.mockResolvedValue({})
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: VM_KEY }) })
    expect(res.status).toBe(200)
    expect((await readJson<any>(res)).data.content).toBe('')
  })

  it('returns the public notes without the secure block, and the block to a holder of vm.notes.secure', async () => {
    pveFetchMock.mockResolvedValue({ description: `Public\n\n${BLOCK}` })
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: VM_KEY }) })
    expect((await readJson<any>(res)).data).toEqual({ content: 'Public', hasSecret: true, secret: BLOCK, secureAllowed: true })
    expect(checkPermissionMock).toHaveBeenCalledWith('vm.notes.secure', 'vm', 'conn-1:pve-node-01:qemu:101')
  })

  it('tells a user without vm.notes.secure that a secure note exists, without giving it', async () => {
    denySecure()
    pveFetchMock.mockResolvedValue({ description: `Public\n\n${BLOCK}` })
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: VM_KEY }) })
    expect((await readJson<any>(res)).data).toEqual({ content: 'Public', hasSecret: true, secret: null, secureAllowed: false })
  })

  it('never gives the block to an API token', async () => {
    principalMock.mockResolvedValue({ ok: true, principal: { kind: 'token', tenantId: 'default' } })
    pveFetchMock.mockResolvedValue({ description: BLOCK })
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: VM_KEY }) })
    expect((await readJson<any>(res)).data).toEqual({ content: '', hasSecret: true, secret: null, secureAllowed: false })
  })

  it('reports no secure note when the description holds none', async () => {
    pveFetchMock.mockResolvedValue({ description: 'Only public' })
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: VM_KEY }) })
    expect((await readJson<any>(res)).data).toEqual({ content: 'Only public', hasSecret: false, secret: null, secureAllowed: true })
  })

  it('404 when the connection cannot be resolved', async () => {
    getConnectionByIdMock.mockRejectedValue(new Error('nope'))
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: VM_KEY }) })
    expect(res.status).toBe(404)
  })

  it('400 on a malformed vmKey', async () => {
    const res = await GET(new Request('http://test.local/_'), { params: Promise.resolve({ vmid: 'bad-key' }) })
    expect(res.status).toBe(400)
  })
})

describe('PUT /api/v1/guests/[vmid]/notes', () => {
  it('writes the description via a PUT to the config endpoint', async () => {
    pveFetchMock.mockResolvedValue({})
    const res = await callRoute(PUT as any, { method: 'PUT', params: { vmid: VM_KEY }, body: { content: 'new note' } })
    expect(res.status).toBe(200)
    expect((await readJson<any>(res)).data.success).toBe(true)
    expect(pveFetchMock).toHaveBeenCalledWith(
      { id: 'conn-1' },
      '/nodes/pve-node-01/qemu/101/config',
      expect.objectContaining({
        method: 'PUT',
        body: 'description=new+note',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      }),
    )
  })

  it('400 when content is not a string', async () => {
    const res = await callRoute(PUT as any, { method: 'PUT', params: { vmid: VM_KEY }, body: { content: 42 } })
    expect(res.status).toBe(400)
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('404 when the connection cannot be resolved', async () => {
    getConnectionByIdMock.mockRejectedValue(new Error('nope'))
    const res = await callRoute(PUT as any, { method: 'PUT', params: { vmid: VM_KEY }, body: { content: 'x' } })
    expect(res.status).toBe(404)
  })
})

describe('PUT /api/v1/guests/[vmid]/notes, secure block', () => {
  const put = (body: Record<string, string | null>) => callRoute(PUT as any, { method: 'PUT', params: { vmid: VM_KEY }, body })

  it('keeps the existing secure block when only the public notes change', async () => {
    pveFetchMock.mockResolvedValueOnce({ description: `Old\n\n${BLOCK}`, digest: 'd1' }).mockResolvedValue({})
    const res = await put({ content: 'New public' })
    expect(res.status).toBe(200)
    expect(writtenDescription()).toBe(`New public\n\n${BLOCK}`)
  })

  it('binds the write to the config it read, so a concurrent edit is not lost', async () => {
    pveFetchMock.mockResolvedValueOnce({ description: 'Old', digest: 'd1' }).mockResolvedValue({})
    await put({ content: 'New' })
    const call = pveFetchMock.mock.calls.find((c: any[]) => c[2]?.method === 'PUT')
    expect(new URLSearchParams(call[2].body).get('digest')).toBe('d1')
  })

  it('answers 409 when Proxmox reports that the config changed meanwhile', async () => {
    pveFetchMock
      .mockResolvedValueOnce({ description: 'Old', digest: 'd1' })
      .mockRejectedValueOnce(new PveApplicationError('PVE 500 /config: detected modified configuration - file changed by other user? Try again.', 500))
    const res = await put({ content: 'New' })
    expect(res.status).toBe(409)
    expect((await readJson<any>(res)).error).toBe('conflict')
  })

  it('writes a new secure block for a holder of vm.notes.secure', async () => {
    pveFetchMock.mockResolvedValueOnce({ description: `Public\n\n${BLOCK}` }).mockResolvedValue({})
    const res = await put({ content: 'Public', secret: BLOCK2 })
    expect(res.status).toBe(200)
    expect(writtenDescription()).toBe(`Public\n\n${BLOCK2}`)
    expect(checkPermissionMock).toHaveBeenCalledWith('vm.notes.secure', 'vm', 'conn-1:pve-node-01:qemu:101')
  })

  it('never returns the block in the response', async () => {
    pveFetchMock.mockResolvedValue({})
    const res = await put({ content: 'Public', secret: BLOCK2 })
    expect(JSON.stringify(await readJson<any>(res))).not.toContain('pxc-secure')
  })

  it('removes the secure block on secret: null', async () => {
    pveFetchMock.mockResolvedValueOnce({ description: `Public\n\n${BLOCK}` }).mockResolvedValue({})
    await put({ content: 'Public', secret: null })
    expect(writtenDescription()).toBe('Public')
  })

  it('stops a user without vm.notes.secure from writing or removing the block', async () => {
    denySecure()
    pveFetchMock.mockResolvedValue({ description: BLOCK })
    expect((await put({ content: 'x', secret: BLOCK2 })).status).toBe(403)
    expect((await put({ content: 'x', secret: null })).status).toBe(403)
    expect(writtenDescription()).toBeNull()
  })

  it('lets a user without vm.notes.secure edit the public notes, the block kept', async () => {
    denySecure()
    pveFetchMock.mockResolvedValueOnce({ description: `Old\n\n${BLOCK}` }).mockResolvedValue({})
    expect((await put({ content: 'New' })).status).toBe(200)
    expect(writtenDescription()).toBe(`New\n\n${BLOCK}`)
  })

  it('stops an API token from writing the block', async () => {
    principalMock.mockResolvedValue({ ok: true, principal: { kind: 'token', tenantId: 'default' } })
    pveFetchMock.mockResolvedValue({})
    expect((await put({ content: 'x', secret: BLOCK2 })).status).toBe(403)
    expect(writtenDescription()).toBeNull()
  })

  it('409 key_changed on a block sealed with a key the tenant no longer uses, before reaching Proxmox', async () => {
    currentKeyMock.mockResolvedValue(false)
    const res = await put({ secret: BLOCK2 })
    expect(res.status).toBe(409)
    expect(await readJson<any>(res)).toEqual({ error: 'key_changed' })
    expect(currentKeyMock).toHaveBeenCalledWith(BLOCK2)
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('removes the block whatever key the tenant uses now', async () => {
    currentKeyMock.mockResolvedValue(false)
    pveFetchMock.mockResolvedValueOnce({ description: `Public\n\n${BLOCK}` }).mockResolvedValue({})
    expect((await put({ secret: null })).status).toBe(200)
    expect(writtenDescription()).toBe('Public')
    expect(currentKeyMock).not.toHaveBeenCalled()
  })

  it('does not look at the tenant key when only the public notes are written', async () => {
    pveFetchMock.mockResolvedValueOnce({ description: `Old\n\n${BLOCK}` }).mockResolvedValue({})
    expect((await put({ content: 'New' })).status).toBe(200)
    expect(currentKeyMock).not.toHaveBeenCalled()
  })

  it('400 on public notes that carry a lookalike of a block: it could not hide the real one, and has no place there', async () => {
    pveFetchMock.mockResolvedValue({ description: BLOCK })
    const res = await put({ content: DECOY })
    expect(res.status).toBe(400)
    expect(writtenDescription()).toBeNull()
  })

  it('keeps the block when the description on Proxmox holds a lookalike before it', async () => {
    pveFetchMock.mockResolvedValueOnce({ description: `${DECOY}\n\n${BLOCK}` }).mockResolvedValue({})
    expect((await put({ content: 'New' })).status).toBe(200)
    expect(writtenDescription()).toBe(`New\n\n${BLOCK}`)
  })

  it('400 on a secret that is not a well-formed block', async () => {
    pveFetchMock.mockResolvedValue({})
    const res = await put({ content: 'x', secret: '<!-- hello -->' })
    expect(res.status).toBe(400)
    expect(writtenDescription()).toBeNull()
  })

  it('400 on public notes that carry a secure block of their own', async () => {
    pveFetchMock.mockResolvedValue({})
    const res = await put({ content: `x\n${BLOCK2}` })
    expect(res.status).toBe(400)
    expect(writtenDescription()).toBeNull()
  })

  it('400 with the limit when the notes and the block exceed the 8 KiB of Proxmox', async () => {
    pveFetchMock.mockResolvedValue({ description: BLOCK })
    const res = await put({ content: 'a'.repeat(8192) })
    expect(res.status).toBe(400)
    expect(await readJson<any>(res)).toMatchObject({ error: 'too_long', max: 8192 })
    expect(writtenDescription()).toBeNull()
  })

  it('keeps the public notes on Proxmox when only the secure block is sent', async () => {
    pveFetchMock.mockResolvedValueOnce({ description: `Edited in Proxmox meanwhile\n\n${BLOCK}` }).mockResolvedValue({})
    const res = await put({ secret: BLOCK2 })
    expect(res.status).toBe(200)
    expect(writtenDescription()).toBe(`Edited in Proxmox meanwhile\n\n${BLOCK2}`)
  })

  it('400 when neither the public notes nor the secure block is sent', async () => {
    pveFetchMock.mockResolvedValue({})
    expect((await put({})).status).toBe(400)
    expect(writtenDescription()).toBeNull()
  })
})
