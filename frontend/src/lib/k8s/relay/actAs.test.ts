import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ cluster: vi.fn(), grants: vi.fn(), ensure: vi.fn() }))

vi.mock('@/lib/db/prisma', () => ({ prisma: { kubernetesCluster: { findUnique: (...a: unknown[]) => m.cluster(...a) } } }))
vi.mock('../userAccess/service', () => ({ rightsGrants: (...a: unknown[]) => m.grants(...a) }))
vi.mock('./bindingCache', () => ({ ensureBindings: (...a: unknown[]) => m.ensure(...a) }))

import { actAsUser, impersonationEnabled, writableNamespaces } from './actAs'

const user = { id: 'u1', email: 'Ann@Example.com' }

beforeEach(() => {
  m.cluster.mockReset().mockResolvedValue({ tenantId: 't1', relayEnabled: true })
  m.grants.mockReset().mockResolvedValue({ cluster: null, namespaces: { shop: 'admin', web: 'edit', api: 'view' } })
  m.ensure.mockReset().mockResolvedValue(true)
})

describe('impersonationEnabled', () => {
  it('follows the cluster\'s relay switch, for its own tenant only', async () => {
    expect(await impersonationEnabled('t1', 'c1')).toBe(true)
    m.cluster.mockResolvedValue({ tenantId: 't1', relayEnabled: false })
    expect(await impersonationEnabled('t1', 'c1')).toBe(false)
    m.cluster.mockResolvedValue({ tenantId: 't2', relayEnabled: true })
    expect(await impersonationEnabled('t1', 'c1')).toBe(false)
    m.cluster.mockResolvedValue(null)
    expect(await impersonationEnabled('t1', 'c1')).toBe(false)
  })
})

describe('writableNamespaces', () => {
  it('keeps the owner and member roles, never a read-only one', () => {
    expect(writableNamespaces({ cluster: null, namespaces: { shop: 'admin', web: 'edit', api: 'view' } })).toEqual(['shop', 'web'])
    expect(writableNamespaces({ cluster: 'view', namespaces: {} })).toEqual([])
  })
})

describe('actAsUser', () => {
  it('acts as the user with the relay\'s groups, from its UI rights, bindings made sure of', async () => {
    const r = await actAsUser('t1', 'c1', user)
    expect(r).toEqual({
      ok: true,
      as: { user: 'proxcenter:user:ann@example.com', groups: ['proxcenter:ns:shop:admin', 'proxcenter:ns:web:edit', 'proxcenter:ns:api:view'] },
      grants: { cluster: null, namespaces: { shop: 'admin', web: 'edit', api: 'view' } },
    })
    expect(m.grants).toHaveBeenCalledWith('u1', 't1', 'c1')
    expect(m.ensure).toHaveBeenCalledWith('t1', 'c1', { cluster: null, namespaces: { shop: 'admin', web: 'edit', api: 'view' } })
  })

  it('refuses while the cluster\'s relay is off, before reading any right', async () => {
    m.cluster.mockResolvedValue({ tenantId: 't1', relayEnabled: false })
    expect(await actAsUser('t1', 'c1', user)).toEqual({ ok: false, status: 403, code: 'impersonation_off' })
    expect(m.grants).not.toHaveBeenCalled()
  })

  it('refuses a user whose rights give nothing in the cluster', async () => {
    m.grants.mockResolvedValue({ cluster: null, namespaces: {} })
    expect(await actAsUser('t1', 'c1', user)).toEqual({ ok: false, status: 403, code: 'no_rights' })
    expect(m.ensure).not.toHaveBeenCalled()
  })

  it('refuses more groups than the orchestrator carries', async () => {
    const namespaces = Object.fromEntries(Array.from({ length: 257 }, (_, i) => [`ns${i}`, 'view' as const]))
    m.grants.mockResolvedValue({ cluster: null, namespaces })
    expect(await actAsUser('t1', 'c1', user)).toEqual({ ok: false, status: 403, code: 'too_many_namespaces' })
  })

  it('answers 502 when the bindings could not be written', async () => {
    m.ensure.mockResolvedValue(false)
    expect(await actAsUser('t1', 'c1', user)).toEqual({ ok: false, status: 502, code: 'bindings_failed' })
  })
})
