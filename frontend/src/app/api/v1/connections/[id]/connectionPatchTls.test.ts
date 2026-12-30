import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute } from '../../../../../__tests__/setup/route-test'

// PATCH /api/v1/connections/[id], certificate trust (roadmap#226): the stored
// token is bound to the address it was confirmed for (F53).

const { findUniqueMock, updateMock, establishMock, pveFetchMock } = vi.hoisted(() => ({
  findUniqueMock: vi.fn(),
  updateMock: vi.fn(),
  establishMock: vi.fn(),
  pveFetchMock: vi.fn(),
}))

class FakeConfirmationRequired extends Error {
  readonly code = 'tls_confirmation_required'
  constructor(readonly view: unknown) { super('confirm') }
}
class FakeProbeError extends Error {}

// Whose client is picked is covered by lib/connections/ownerPrisma.routes.db.test.ts.
vi.mock('@/lib/connections/ownerPrisma', async () => ({ getConnectionOwnerPrisma: (await import('@/lib/tenant')).getSessionPrisma }))
vi.mock('@/lib/tenant', () => ({
  getSessionPrisma: async () => ({ connection: { findUnique: findUniqueMock, update: updateMock } }),
  getCurrentTenantId: async () => 'default',
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: { connection: { findUnique: vi.fn() } } }))
vi.mock('@/lib/rbac', () => ({ checkPermission: async () => null, PERMISSIONS: { CONNECTION_MANAGE: 'connection.manage' } }))
vi.mock('@/lib/vdc/scope', () => ({ getVdcScope: async () => null }))
vi.mock('@/lib/crypto/secret', () => ({ encryptSecret: (s: string) => `enc:${s}`, decryptSecret: (s: string) => s.replace(/^enc:/, '') }))
vi.mock('@/lib/schemas', () => ({ updateConnectionSchema: { safeParse: (b: any) => ({ success: true, data: b }) } }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: pveFetchMock }))
vi.mock('@/lib/proxmox/discoverNodeIps', () => ({ discoverNodeIps: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/orchestrator/client', () => ({ orchestratorFetch: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/audit', () => ({ audit: vi.fn() }))
vi.mock('@/lib/connections/getConnection', () => ({ invalidateConnectionCache: vi.fn() }))
vi.mock('@/lib/cache/inventoryCache', () => ({ invalidateInventoryCache: vi.fn() }))
vi.mock('@/lib/auth/requireEnterprise', () => ({ hasServerFeature: async () => true }))
vi.mock('@/lib/proxmox/tlsCapture', async importActual => ({
  ...(await importActual<typeof import('@/lib/proxmox/tlsCapture')>()),
  TlsProbeError: FakeProbeError,
}))
vi.mock('@/lib/connections/tlsTrustService', () => ({
  establishTrust: establishMock,
  TlsConfirmationRequired: FakeConfirmationRequired,
  confirmationResponseBody: (e: any) => ({ code: e.code, tls: e.view }),
  confirmingActor: async () => 'admin@lab.test',
}))

const CA = { kind: 'cluster_ca', pem: 'PEM', fingerprint: 'CA:FP', checkName: true }

const row = (over: Record<string, unknown> = {}) => ({
  type: 'pve',
  baseUrl: 'https://10.0.0.1:8006',
  insecureTLS: false,
  apiTokenEnc: 'enc:root@pam!t=s',
  tlsTrustKind: 'cluster_ca',
  tlsTrustPem: 'PEM',
  tlsTrustFingerprint: 'CA:FP',
  tlsCheckName: true,
  ...over,
})

async function patch(body: Record<string, unknown>) {
  const { PATCH } = await import('./route')
  return callRoute(PATCH, { method: 'PATCH', params: { id: 'c1' }, body })
}

beforeEach(() => {
  findUniqueMock.mockReset()
  updateMock.mockReset().mockResolvedValue({ id: 'c1', name: 'pve' })
  establishMock.mockReset()
  pveFetchMock.mockReset().mockResolvedValue([])
})

describe('a verified connection', () => {
  it('moving to a new address asks the new certificate to be confirmed, nothing saved', async () => {
    findUniqueMock.mockResolvedValue(row())
    establishMock.mockRejectedValue(new FakeConfirmationRequired({ address: 'https://evil:8006' }))
    const res = await patch({ baseUrl: 'https://evil:8006' })
    expect(res.status).toBe(409)
    expect((await res.json()).code).toBe('tls_confirmation_required')
    expect(establishMock.mock.calls[0][0]).toMatchObject({ baseUrl: 'https://evil:8006', apiToken: 'root@pam!t=s', tokenAlreadyInUse: false, previousFingerprint: 'CA:FP' })
    expect(updateMock).not.toHaveBeenCalled()
  })

  it('stores the new anchor once confirmed', async () => {
    findUniqueMock.mockResolvedValue(row())
    establishMock.mockResolvedValue(CA)
    const res = await patch({ baseUrl: 'https://10.0.0.2:8006', tlsConfirmFingerprint: 'AA' })
    expect(res.status).toBe(200)
    const data = updateMock.mock.calls[0][0].data
    expect(data).toMatchObject({ insecureTLS: false, tlsTrustKind: 'cluster_ca', tlsTrustFingerprint: 'CA:FP', tlsConfirmedBy: 'admin@lab.test' })
    expect(pveFetchMock.mock.calls[0][0]).toMatchObject({ tls: CA })
  })

  it('turning verification off needs the token typed again', async () => {
    findUniqueMock.mockResolvedValue(row())
    const res = await patch({ insecureTLS: true })
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe('tls_token_required')
    expect(updateMock).not.toHaveBeenCalled()
  })

  it('turning verification off with a new token clears the anchor', async () => {
    findUniqueMock.mockResolvedValue(row())
    expect((await patch({ insecureTLS: true, apiToken: 'root@pam!t=new' })).status).toBe(200)
    expect(updateMock.mock.calls[0][0].data).toMatchObject({ insecureTLS: true, tlsTrustKind: null, tlsTrustPem: null })
  })

  it('the same address written differently keeps the anchor, nothing re-asked', async () => {
    findUniqueMock.mockResolvedValue(row())
    expect((await patch({ baseUrl: 'https://10.0.0.1:8006/', insecureTLS: false, name: 'x' })).status).toBe(200)
    expect(establishMock).not.toHaveBeenCalled()
    expect(updateMock.mock.calls[0][0].data).not.toHaveProperty('tlsTrustKind')
  })

  it('an unreachable new address is a 400 with the reason', async () => {
    findUniqueMock.mockResolvedValue(row())
    establishMock.mockRejectedValue(new FakeProbeError('Unable to reach'))
    expect((await patch({ baseUrl: 'https://10.0.0.9:8006' })).status).toBe(400)
  })
})

describe('a connection that does not verify yet', () => {
  it('moving it without the token typed again is refused: the stored token never goes unverified to a new address', async () => {
    findUniqueMock.mockResolvedValue(row({ insecureTLS: true, tlsTrustKind: null, tlsTrustPem: null }))
    const res = await patch({ baseUrl: 'https://evil:8006' })
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe('tls_token_required')
    expect(pveFetchMock).not.toHaveBeenCalled()
  })

  it('moving it with a new token stays the operator’s explicit choice', async () => {
    findUniqueMock.mockResolvedValue(row({ insecureTLS: true, tlsTrustKind: null, tlsTrustPem: null }))
    expect((await patch({ baseUrl: 'https://10.0.0.2:8006', apiToken: 'root@pam!t=new' })).status).toBe(200)
  })

  it('switching verification on reads the authority with the token already in use', async () => {
    findUniqueMock.mockResolvedValue(row({ type: 'pbs', insecureTLS: true, tlsTrustKind: null, tlsTrustPem: null }))
    establishMock.mockResolvedValue({ kind: 'certificate', pem: 'P', fingerprint: 'PB:FP', checkName: true })
    expect((await patch({ insecureTLS: false, tlsConfirmFingerprint: 'PB:FP' })).status).toBe(200)
    expect(establishMock.mock.calls[0][0]).toMatchObject({ type: 'pbs', tokenAlreadyInUse: true })
    expect(updateMock.mock.calls[0][0].data).toMatchObject({ insecureTLS: false, tlsTrustKind: 'certificate', fingerprint: 'PB:FP' })
  })
})

describe('other hypervisors', () => {
  it('are left alone', async () => {
    findUniqueMock.mockResolvedValue(row({ type: 'vmware', insecureTLS: true }))
    expect((await patch({ baseUrl: 'https://10.0.0.1:8006/', name: 'esxi' })).status).toBe(200)
    expect(establishMock).not.toHaveBeenCalled()
  })

  it.each(['vmware', 'hyperv', 'nutanix', 'xcpng'])('ask for the password again when a %s connection moves or stops checking the certificate', async type => {
    for (const change of [{ baseUrl: 'https://other.example' }, { insecureTLS: true }]) {
      updateMock.mockClear()
      findUniqueMock.mockResolvedValue(row({ type, baseUrl: 'https://esxi.lab', apiTokenEnc: 'enc:root:pw' }))
      const res = await patch({ ...change, vmwareUser: 'root' })
      expect(res.status).toBe(400)
      expect((await res.json()).code).toBe('secret_retype_required')
      expect(updateMock).not.toHaveBeenCalled()

      expect((await patch({ ...change, vmwareUser: 'root', vmwarePassword: 'typed' })).status).toBe(200)
      expect(updateMock.mock.calls[0][0].data.apiTokenEnc).toBe('enc:root:typed')
    }
  })
})

describe('Ceph re-detection when the connection details change (ui#1617)', () => {
  it('asks a node with ceph-mon, not the Ceph client node listed first', async () => {
    findUniqueMock.mockResolvedValue(row())
    pveFetchMock.mockImplementation(async (_c: unknown, path: string) => {
      if (path === '/nodes') return [{ node: 'edge01', status: 'online' }, { node: 'pve1', status: 'online' }]
      if (path === '/cluster/ceph/metadata?scope=versions') return { node: { pve1: {} } }
      if (path === '/nodes/edge01/ceph/status') throw new Error('PVE 500: binary not installed: /usr/bin/ceph-mon')
      if (path === '/nodes/pve1/ceph/status') return { health: { status: 'HEALTH_OK' } }
      return []
    })
    expect((await patch({ insecureTLS: true, apiToken: 'root@pam!t=new' })).status).toBe(200)
    expect(updateMock.mock.calls[0][0].data).toMatchObject({ hasCeph: true })
  })

  it('leaves hasCeph alone when the nodes cannot be listed', async () => {
    findUniqueMock.mockResolvedValue(row())
    pveFetchMock.mockRejectedValue(new Error('fetch failed'))
    expect((await patch({ insecureTLS: true, apiToken: 'root@pam!t=new' })).status).toBe(200)
    expect(updateMock.mock.calls[0][0].data).not.toHaveProperty('hasCeph')
  })
})

describe('the saved SSH password', () => {
  const ssh = { sshEnabled: true, sshAuthMethod: 'password', sshPassEnc: 'enc:ssh' }
  const moved = { baseUrl: 'https://other.example:8006', apiToken: 'root@pam!t=new', insecureTLS: true }

  it('is asked again when the connection moves to another host', async () => {
    findUniqueMock.mockResolvedValue(row(ssh))
    const res = await patch({ ...moved, sshAuthMethod: 'password' })
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe('ssh_secret_retype_required')
    expect(updateMock).not.toHaveBeenCalled()

    expect((await patch({ ...moved, sshPassword: 'typed' })).status).toBe(200)
  })

  it('stays on the same host, with a key, or when SSH is turned off', async () => {
    findUniqueMock.mockResolvedValue(row(ssh))
    expect((await patch({ ...moved, baseUrl: 'https://10.0.0.1:443' })).status).toBe(200)
    expect((await patch({ ...moved, sshEnabled: false })).status).toBe(200)
    findUniqueMock.mockResolvedValue(row({ ...ssh, sshAuthMethod: 'key', sshKeyEnc: 'enc:key' }))
    expect((await patch(moved)).status).toBe(200)
  })

  it('is asked again when the method is cleared along, and is never the passphrase of a former key', async () => {
    findUniqueMock.mockResolvedValue(row(ssh))
    expect((await patch({ ...moved, sshAuthMethod: null })).status).toBe(400)

    findUniqueMock.mockResolvedValue(row({ ...ssh, sshAuthMethod: 'key', sshKeyEnc: 'enc:key' }))
    expect((await patch({ sshAuthMethod: 'password' })).status).toBe(200)
    expect(updateMock.mock.calls[0][0].data.sshPassEnc).toBeNull()
  })
})
