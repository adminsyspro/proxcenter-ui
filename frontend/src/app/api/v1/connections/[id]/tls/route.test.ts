import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute } from '../../../../../../__tests__/setup/route-test'
import { makeAuthority, makeNodeCert, makeSelfSigned, type TestCert } from '@/lib/proxmox/tlsTestKit'
import { pemFingerprint } from '@/lib/proxmox/tlsTrust'

// GET/POST /api/v1/connections/[id]/tls, the lock icon of the list (roadmap#226).

const { findUniqueMock, scopedFindMock, tenantRef, updateMock, establishMock, probeMock, permMock, auditMock, FakeConfirmationRequired, FakeProbeError } = vi.hoisted(() => {
  class FakeConfirmationRequired extends Error {
    readonly code = 'tls_confirmation_required'
    constructor(readonly view: unknown) { super('confirm') }
  }
  class FakeProbeError extends Error {}
  return {
    findUniqueMock: vi.fn(),
    scopedFindMock: vi.fn(),
    tenantRef: { id: 'default' },
    updateMock: vi.fn(),
    establishMock: vi.fn(),
    probeMock: vi.fn(),
    permMock: vi.fn(),
    auditMock: vi.fn(),
    FakeConfirmationRequired,
    FakeProbeError,
  }
})

vi.mock('@/lib/db/prisma', () => ({ prisma: { connection: { findUnique: findUniqueMock, update: updateMock } } }))
vi.mock('@/lib/rbac', () => ({ checkPermission: () => permMock(), PERMISSIONS: { CONNECTION_MANAGE: 'connection.manage' } }))
vi.mock('@/lib/tenant/iaasGuard', () => ({ denyIaasTenant: async () => null }))
// Session client = the caller's own rows; the provider also reaches the whole fleet.
vi.mock('@/lib/tenant', () => ({
  getSessionPrisma: async () => ({ connection: { findUnique: scopedFindMock } }),
  getCurrentTenantId: async () => tenantRef.id,
}))
vi.mock('@/lib/crypto/secret', () => ({ decryptSecret: (s: string) => s }))
vi.mock('@/lib/connections/getConnection', () => ({ invalidateConnectionCache: vi.fn() }))
vi.mock('@/lib/cache/inventoryCache', () => ({ invalidateInventoryCache: vi.fn() }))
vi.mock('@/lib/orchestrator/client', () => ({ orchestratorFetch: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/audit', () => ({ audit: auditMock }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_o: unknown, h: unknown) => h }))
vi.mock('@/lib/proxmox/tlsCapture', async importActual => ({
  ...(await importActual<typeof import('@/lib/proxmox/tlsCapture')>()),
  probeTls: probeMock,
  TlsProbeError: FakeProbeError,
}))
vi.mock('@/lib/connections/tlsTrustService', () => ({
  establishTrust: establishMock,
  TlsConfirmationRequired: FakeConfirmationRequired,
  confirmationResponseBody: (e: any) => ({ code: e.code, tls: e.view }),
  confirmingActor: async () => 'admin@lab.test',
}))

import { GET, POST } from './route'

let ca: Awaited<ReturnType<typeof makeAuthority>>
let node: TestCert
let other: TestCert
let pbs: TestCert

beforeAll(async () => {
  ca = await makeAuthority()
  node = await makeNodeCert(ca, 'pve1', ['10.0.0.1'])
  other = await makeNodeCert(await makeAuthority('22222222-2222-2222-2222-222222222222'), 'pve1', ['10.0.0.1'])
  pbs = await makeSelfSigned('pbs', ['pbs'])
}, 60_000)

const row = (over: Record<string, unknown> = {}) => ({
  id: 'c1', name: 'PVE-DR', type: 'pve', baseUrl: 'https://10.0.0.1:8006', insecureTLS: true, apiTokenEnc: 'tok',
  tlsConfirmedBy: null, tlsConfirmedAt: null, tlsTrustKind: null, tlsTrustPem: null, tlsTrustFingerprint: null, tlsCheckName: true,
  ...over,
})
const verifiedRow = () => row({
  insecureTLS: false, tlsTrustKind: 'cluster_ca', tlsTrustPem: ca.pem, tlsTrustFingerprint: pemFingerprint(ca.pem),
  tlsConfirmedBy: 'admin@lab.test', tlsConfirmedAt: new Date('2026-12-15T09:00:00Z'),
})
const probeOf = (cert: TestCert, nameMatches = true) => ({ presented: { pem: cert.certPem }, nameMatches })

const get = async () => callRoute(GET, { params: { id: 'c1' } })
const post = async (body: Record<string, string>) => callRoute(POST, { method: 'POST', params: { id: 'c1' }, body })
const FP = Array(32).fill('AB').join(':')

beforeEach(() => {
  tenantRef.id = 'default'
  scopedFindMock.mockReset().mockResolvedValue(null)
  findUniqueMock.mockReset()
  updateMock.mockReset().mockResolvedValue({})
  establishMock.mockReset()
  probeMock.mockReset()
  permMock.mockReset().mockResolvedValue(null)
  auditMock.mockReset()
})

describe('GET', () => {
  it('needs the manage right: reading the authority sends the token', async () => {
    permMock.mockResolvedValue(new Response('no', { status: 403 }))
    expect((await get()).status).toBe(403)
  })

  it('is a 404 for a connection that is not PVE or PBS', async () => {
    findUniqueMock.mockResolvedValue(row({ type: 'vmware' }))
    expect((await get()).status).toBe(404)
  })

  it('not verified: the window, with the token already in use', async () => {
    findUniqueMock.mockResolvedValue(row())
    establishMock.mockRejectedValue(new FakeConfirmationRequired({ confirmFingerprint: 'CA' }))
    const body = await (await get()).json()
    expect(body.data).toMatchObject({ status: 'insecure', confirmation: { confirmFingerprint: 'CA' }, systemTrusted: false })
    expect(establishMock.mock.calls[0][0]).toMatchObject({ tokenAlreadyInUse: true })
  })

  it('not verified but publicly trusted: verification can just be turned on', async () => {
    findUniqueMock.mockResolvedValue(row())
    establishMock.mockResolvedValue(null)
    expect((await (await get()).json()).data).toMatchObject({ status: 'insecure', systemTrusted: true, confirmation: null })
  })

  it('system authorities: nothing to show', async () => {
    findUniqueMock.mockResolvedValue(row({ insecureTLS: false }))
    expect((await (await get()).json()).data).toEqual({ status: 'system' })
  })

  it('verified and still vouching: the current anchor and who confirmed it', async () => {
    findUniqueMock.mockResolvedValue(verifiedRow())
    probeMock.mockResolvedValue(probeOf(node))
    const data = (await (await get()).json()).data
    expect(data.status).toBe('verified')
    expect(data.current).toMatchObject({ kind: 'cluster_ca', confirmedBy: 'admin@lab.test', confirmedAt: '2026-12-15T09:00:00.000Z', anchor: { clusterId: '8e5ba621-68b4-4c32-bc58-46b38687fd72' } })
  })

  it('verified but the certificate changed: the window, without sending the token', async () => {
    findUniqueMock.mockResolvedValue(verifiedRow())
    probeMock.mockResolvedValue(probeOf(other))
    establishMock.mockRejectedValue(new FakeConfirmationRequired({ changedFrom: 'X' }))
    const data = (await (await get()).json()).data
    expect(data).toMatchObject({ status: 'changed', confirmation: { changedFrom: 'X' } })
    expect(establishMock.mock.calls[0][0].tokenAlreadyInUse).toBeUndefined()
  })

  it('a name check that no longer passes counts as changed', async () => {
    findUniqueMock.mockResolvedValue(verifiedRow())
    probeMock.mockResolvedValue(probeOf(node, false))
    establishMock.mockResolvedValue(null)
    expect((await (await get()).json()).data).toMatchObject({ status: 'changed', systemTrusted: true })
  })

  it('an exact certificate still vouches only for itself', async () => {
    findUniqueMock.mockResolvedValue(row({ type: 'pbs', insecureTLS: false, tlsTrustKind: 'certificate', tlsTrustPem: pbs.certPem, tlsTrustFingerprint: pemFingerprint(pbs.certPem) }))
    probeMock.mockResolvedValue(probeOf(pbs, false))
    expect((await (await get()).json()).data.status).toBe('verified')
  })

  it('an unreachable server is a 502', async () => {
    findUniqueMock.mockResolvedValue(verifiedRow())
    probeMock.mockRejectedValue(new FakeProbeError('Unable to reach'))
    expect((await get()).status).toBe(502)
  })
})

describe('tenant scope', () => {
  it('an MSP tenant reaches its own connection', async () => {
    tenantRef.id = 'msp-1'
    scopedFindMock.mockResolvedValue(row({ insecureTLS: false }))
    expect((await (await get()).json()).data).toEqual({ status: 'system' })
    expect(findUniqueMock).not.toHaveBeenCalled()
  })

  it('another tenant\'s connection is not found, and nothing is written', async () => {
    tenantRef.id = 'msp-1'
    findUniqueMock.mockResolvedValue(row())
    expect((await get()).status).toBe(404)
    expect((await post({ fingerprint: FP })).status).toBe(404)
    expect(findUniqueMock).not.toHaveBeenCalled()
    expect(establishMock).not.toHaveBeenCalled()
    expect(updateMock).not.toHaveBeenCalled()
  })
})

describe('POST', () => {
  it('stores the confirmed anchor, turns verification on and journals it', async () => {
    findUniqueMock.mockResolvedValueOnce(row()).mockResolvedValue(verifiedRow())
    establishMock.mockResolvedValue({ kind: 'cluster_ca', pem: ca.pem, fingerprint: pemFingerprint(ca.pem), checkName: true })
    probeMock.mockResolvedValue(probeOf(node))
    const res = await post({ fingerprint: FP })
    expect(res.status).toBe(200)
    expect(establishMock.mock.calls[0][0]).toMatchObject({ confirmFingerprint: FP, tokenAlreadyInUse: true })
    expect(updateMock.mock.calls[0][0].data).toMatchObject({ insecureTLS: false, tlsTrustKind: 'cluster_ca', tlsConfirmedBy: 'admin@lab.test' })
    expect(auditMock.mock.calls[0][0].details).toMatchObject({ tlsVerification: 'on', previous: 'not verified' })
    expect((await res.json()).data.status).toBe('verified')
  })

  it('a PBS certificate also becomes its storage fingerprint', async () => {
    findUniqueMock.mockResolvedValue(row({ type: 'pbs' }))
    establishMock.mockResolvedValue({ kind: 'certificate', pem: pbs.certPem, fingerprint: 'PB:FP', checkName: true })
    probeMock.mockResolvedValue(probeOf(pbs))
    await post({ fingerprint: FP })
    expect(updateMock.mock.calls[0][0].data).toMatchObject({ fingerprint: 'PB:FP' })
  })

  it('ignores a malformed fingerprint and answers 409 with the window', async () => {
    findUniqueMock.mockResolvedValue(row())
    establishMock.mockRejectedValue(new FakeConfirmationRequired({ confirmFingerprint: 'CA' }))
    const res = await post({ fingerprint: 'nope' })
    expect(res.status).toBe(409)
    expect(establishMock.mock.calls[0][0].confirmFingerprint).toBeNull()
    expect(updateMock).not.toHaveBeenCalled()
  })

  it('an unreachable server is a 502, nothing stored', async () => {
    findUniqueMock.mockResolvedValue(row())
    establishMock.mockRejectedValue(new FakeProbeError('down'))
    expect((await post({ fingerprint: FP })).status).toBe(502)
    expect(updateMock).not.toHaveBeenCalled()
  })

  it('is a 404 for an unknown connection', async () => {
    findUniqueMock.mockResolvedValue(null)
    expect((await post({ fingerprint: FP })).status).toBe(404)
  })
})
