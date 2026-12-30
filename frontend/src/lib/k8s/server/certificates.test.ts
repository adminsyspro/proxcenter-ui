import { describe, expect, it, vi } from 'vitest'
import { certInfoFromPem, clearCertificateCache, readClusterCertificates } from './certificates'
import type { BuildKubeClientInput } from './client'

// Self-signed, CN=pxc-fixture-ca, valid 2026-01-01 to 2036-01-01 (openssl, P-256).
const PEM = `-----BEGIN CERTIFICATE-----
MIIBhzCCAS2gAwIBAgIUd5SymwipjxY7ffpNNb8G4MdkVIgwCgYIKoZIzj0EAwIw
GTEXMBUGA1UEAwwOcHhjLWZpeHR1cmUtY2EwHhcNMjYwMTAxMDAwMDAwWhcNMzYw
MTAxMDAwMDAwWjAZMRcwFQYDVQQDDA5weGMtZml4dHVyZS1jYTBZMBMGByqGSM49
AgEGCCqGSM49AwEHA0IABOP2m7yaUrnTpMsESVN4yawNaTrqo5/oMO78aVMKeWTw
oGEUtX3P5og8uOcYLUp+BpN9yJ/SwkYTgzgMJCsuhlmjUzBRMB0GA1UdDgQWBBQf
V1zk7dcJGGdSif+jpXTgPVforDAfBgNVHSMEGDAWgBQfV1zk7dcJGGdSif+jpXTg
PVforDAPBgNVHRMBAf8EBTADAQH/MAoGCCqGSM49BAMCA0gAMEUCIEB61LzjRTdb
0BuM6STIU+wpvN5RU4tM7oe3PI3MPYTUAiEAo70+E9lkQPvmRqwHgfwdPIeY2bGQ
oWJlYy3JpJRvVR4=
-----END CERTIFICATE-----`

const input = (over: Partial<BuildKubeClientInput> = {}): BuildKubeClientInput => ({
  clusterId: 'k1', credentialVersion: 1, server: 'https://10.42.0.92:6443', cred: { type: 'token', value: 'tok' }, caData: PEM, ...over,
})

describe('certInfoFromPem', () => {
  it('reads the subject and the expiry', () => {
    expect(certInfoFromPem('ca', PEM)).toEqual({ id: 'ca', subject: 'CN=pxc-fixture-ca', notAfter: '2036-01-01T00:00:00.000Z' })
  })
  it('gives nothing for what is not a certificate', () => {
    expect(certInfoFromPem('ca', 'not a pem')).toBeNull()
  })
})

describe('readClusterCertificates', () => {
  it('reads the API server, the authority and nothing more for a token', async () => {
    clearCertificateCache()
    const peer = vi.fn(async () => PEM)
    const r = await readClusterCertificates(input(), peer)
    expect(r.certificates.map(c => c.id)).toEqual(['apiserver', 'ca'])
    expect(r.apiServerError).toBeUndefined()
    expect(peer).toHaveBeenCalledTimes(1)
  })

  it('adds the client certificate ProxCenter signs in with', async () => {
    clearCertificateCache()
    const r = await readClusterCertificates(input({ cred: { type: 'client_cert', value: PEM } }), async () => PEM)
    expect(r.certificates.map(c => c.id)).toEqual(['apiserver', 'ca', 'client'])
  })

  it('keeps the others when the API server does not answer', async () => {
    clearCertificateCache()
    const r = await readClusterCertificates(input(), async () => { throw new Error('ECONNREFUSED') })
    expect(r.certificates.map(c => c.id)).toEqual(['ca'])
    expect(r.apiServerError).toBe('unreachable')
  })

  it('says the guard refused the address', async () => {
    clearCertificateCache()
    const r = await readClusterCertificates(input(), async () => { throw new Error('SSRF guard: refusing to dial blocked IP 127.0.0.1') })
    expect(r.apiServerError).toBe('blocked')
  })

  it('asks the API server once an hour per credential', async () => {
    clearCertificateCache()
    const peer = vi.fn(async () => PEM)
    await readClusterCertificates(input(), peer)
    await readClusterCertificates(input(), peer)
    await readClusterCertificates(input({ credentialVersion: 2 }), peer)
    expect(peer).toHaveBeenCalledTimes(2)
  })

  it('asks again a minute after a failed handshake', async () => {
    clearCertificateCache()
    vi.useFakeTimers()
    try {
      const peer = vi.fn(async () => { throw new Error('ECONNREFUSED') })
      await readClusterCertificates(input(), peer)
      await readClusterCertificates(input(), peer)
      vi.advanceTimersByTime(61_000)
      await readClusterCertificates(input(), peer)
      expect(peer).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads the handshake through the SSRF guard, which refuses a loopback address', async () => {
    clearCertificateCache()
    const token = await readClusterCertificates(input({ server: 'https://127.0.0.1:1' }))
    expect(token.apiServerError).toBe('blocked')
    clearCertificateCache()
    const cert = await readClusterCertificates(input({ server: 'https://127.0.0.1:1', cred: { type: 'client_cert', value: PEM } }))
    expect(cert.apiServerError).toBe('blocked')
    expect(cert.certificates.map(c => c.id)).toEqual(['ca', 'client'])
  })

  it('reads an expired or untrusted certificate again without checking it, and without credentials', async () => {
    clearCertificateCache()
    const peer = vi.fn(async (_i: BuildKubeClientInput, opts?: { verify: boolean }) => {
      if (opts?.verify !== false) throw Object.assign(new Error('certificate has expired'), { code: 'CERT_HAS_EXPIRED' })
      return PEM
    })
    const r = await readClusterCertificates(input({ cred: { type: 'client_cert', value: PEM } }), peer)
    expect(r.certificates.map(c => c.id)).toEqual(['apiserver', 'ca', 'client'])
    expect(r.apiServerError).toBeUndefined()
    expect(peer).toHaveBeenCalledTimes(2)
    expect(peer.mock.calls[1][1]).toEqual({ verify: false })
  })

  it('does not retry a network failure without checking', async () => {
    clearCertificateCache()
    const peer = vi.fn(async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) })
    expect((await readClusterCertificates(input(), peer)).apiServerError).toBe('unreachable')
    expect(peer).toHaveBeenCalledTimes(1)
  })
})
