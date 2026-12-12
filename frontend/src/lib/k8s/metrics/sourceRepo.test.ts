import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({ findFirst: vi.fn(), upsert: vi.fn(), deleteMany: vi.fn() }))
vi.mock('@/lib/db/prisma', () => ({ prisma: { kubernetesMetricsSource: db } }))
vi.mock('@/lib/crypto/secret', () => ({ encryptSecret: (s: string) => `enc(${s})`, decryptSecret: (s: string) => s.replace(/^enc\((.*)\)$/, '$1') }))

import { deleteMetricsSource, getMetricsSource, saveMetricsSource, toView, validMetricsSourceInput } from './sourceRepo'

const stored = {
  clusterId: 'c1', tenantId: 't1', mode: 'external', serviceNamespace: null, serviceName: null, servicePort: null,
  externalUrl: 'https://prom.example:9090', tokenEnc: 'enc(s3cret)', caDataPem: null, insecureSkipTlsVerify: false,
  matchers: 'cluster="prod"', updatedBy: 'a@b', updatedAt: new Date('2026-12-03T10:00:00Z'),
}

beforeEach(() => { for (const f of Object.values(db)) f.mockReset() })

describe('validMetricsSourceInput', () => {
  it('accepts each mode with its fields', () => {
    expect(validMetricsSourceInput({ mode: 'auto' }).ok).toBe(true)
    expect(validMetricsSourceInput({ mode: 'service', serviceNamespace: 'monitoring', serviceName: 'prometheus-k8s', servicePort: 9090 }).ok).toBe(true)
    expect(validMetricsSourceInput({ mode: 'external', externalUrl: 'https://prom.example:9090', token: 'x', matchers: 'cluster="prod",env="eu"' }).ok).toBe(true)
  })

  it('refuses what cannot be queried', () => {
    for (const bad of [
      { mode: 'magic' },
      { mode: 'service', serviceNamespace: 'Mon', serviceName: 'p', servicePort: 9090 },
      { mode: 'service', serviceNamespace: 'm', serviceName: 'p', servicePort: 70000 },
      { mode: 'external', externalUrl: 'http://prom.example' },
      { mode: 'external', externalUrl: 'not a url' },
      { mode: 'auto', matchers: 'cluster=prod' },
      { mode: 'auto', matchers: 'x'.repeat(201) },
    ]) expect(validMetricsSourceInput(bad).ok, JSON.stringify(bad)).toBe(false)
  })
})

describe('sourceRepo', () => {
  it('reads the source with its token decrypted, the view only says a token exists', async () => {
    db.findFirst.mockResolvedValue(stored)
    const row = await getMetricsSource('t1', 'c1')
    expect(row?.token).toBe('s3cret')
    expect(db.findFirst).toHaveBeenCalledWith({ where: { tenantId: 't1', clusterId: 'c1' } })
    const view = toView(row)
    expect(view).toMatchObject({ mode: 'external', externalUrl: 'https://prom.example:9090', matchers: 'cluster="prod"', hasToken: true })
    expect(JSON.stringify(view)).not.toContain('s3cret')
    expect(toView(null)).toEqual({ mode: 'auto', insecureSkipTlsVerify: false, hasToken: false })
  })

  it('encrypts a new token, keeps the stored one when none is sent, clears it on request', async () => {
    db.findFirst.mockResolvedValue(stored)
    db.upsert.mockImplementation(async (a: any) => ({ ...stored, ...a.update }))
    await saveMetricsSource('t1', 'c1', { mode: 'external', externalUrl: 'https://p.example', token: 'n3w' }, 'a@b')
    expect(db.upsert.mock.calls[0][0].update.tokenEnc).toBe('enc(n3w)')
    await saveMetricsSource('t1', 'c1', { mode: 'external', externalUrl: 'https://prom.example:9090' }, 'a@b')
    expect(db.upsert.mock.calls[1][0].update.tokenEnc).toBe('enc(s3cret)')
    await saveMetricsSource('t1', 'c1', { mode: 'external', externalUrl: 'https://prom.example:9090', clearToken: true }, 'a@b')
    expect(db.upsert.mock.calls[2][0].update.tokenEnc).toBeNull()
  })

  it('never sends the stored token to another address', async () => {
    db.findFirst.mockResolvedValue(stored)
    db.upsert.mockImplementation(async ({ update }: any) => ({ ...stored, ...update }))
    await saveMetricsSource('t1', 'c1', { mode: 'external', externalUrl: 'https://evil.example' }, 'b@c')
    expect(db.upsert.mock.calls[0][0].update.tokenEnc).toBeNull()
    await saveMetricsSource('t1', 'c1', { mode: 'external', externalUrl: 'https://prom.example:9090/thanos' }, 'b@c')
    expect(db.upsert.mock.calls[1][0].update.tokenEnc).toBe('enc(s3cret)')
    // Same address, weaker TLS: verification turned off, or another authority trusted.
    await saveMetricsSource('t1', 'c1', { mode: 'external', externalUrl: 'https://prom.example:9090', insecureSkipTlsVerify: true }, 'b@c')
    expect(db.upsert.mock.calls[2][0].update.tokenEnc).toBeNull()
    await saveMetricsSource('t1', 'c1', { mode: 'external', externalUrl: 'https://prom.example:9090', caDataPem: '-----BEGIN CERTIFICATE-----\nother' }, 'b@c')
    expect(db.upsert.mock.calls[3][0].update.tokenEnc).toBeNull()
  })

  it('back to automatic when the row is deleted', async () => {
    db.deleteMany.mockResolvedValue({ count: 1 })
    expect(await deleteMetricsSource('t1', 'c1')).toBe(true)
    expect(db.deleteMany).toHaveBeenCalledWith({ where: { tenantId: 't1', clusterId: 'c1' } })
  })
})
