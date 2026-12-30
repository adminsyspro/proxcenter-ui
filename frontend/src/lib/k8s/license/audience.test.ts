import { describe, it, expect, vi, beforeEach } from 'vitest'

const providerMock = vi.fn()
const permissionMock = vi.fn()
vi.mock('@/lib/tenant', () => ({ requireProviderTenant: (...a: any[]) => providerMock(...a) }))
vi.mock('@/lib/rbac', () => ({ checkPermission: (...a: any[]) => permissionMock(...a), PERMISSIONS: { ADMIN_SETTINGS: 'admin.settings' } }))

import { canSeeQuotaFigures, quotaResponseForCaller, usageForCaller } from './audience'

const denied = () => new Response('no', { status: 403 })

beforeEach(() => {
  providerMock.mockReset().mockResolvedValue(null)
  permissionMock.mockReset().mockResolvedValue(null)
})

describe('canSeeQuotaFigures', () => {
  it('the provider tenant with the right that manages licences sees the figures', async () => {
    expect(await canSeeQuotaFigures()).toBe(true)
    expect(permissionMock).toHaveBeenCalledWith('admin.settings')
  })
  it('a provider user without that right does not', async () => {
    permissionMock.mockResolvedValue(denied())
    expect(await canSeeQuotaFigures()).toBe(false)
  })
  it('a tenant user does not, whatever its rights', async () => {
    providerMock.mockResolvedValue(denied())
    expect(await canSeeQuotaFigures()).toBe(false)
    expect(permissionMock).not.toHaveBeenCalled()
  })
  it('fails closed when the caller cannot be told', async () => {
    providerMock.mockRejectedValue(new Error('no session'))
    expect(await canSeeQuotaFigures()).toBe(false)
  })
})

const quotaRefusal = () => Response.json({ error: 'K8S_NODE_QUOTA', licensed: 10, used: 9, requested: 3 }, { status: 403 })

describe('quotaResponseForCaller', () => {
  it('keeps the figures for a provider-side caller', async () => {
    const res = await quotaResponseForCaller(quotaRefusal())
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'K8S_NODE_QUOTA', licensed: 10, used: 9, requested: 3 })
  })
  it('strips them for a tenant caller', async () => {
    providerMock.mockResolvedValue(denied())
    const res = await quotaResponseForCaller(quotaRefusal())
    expect(res.status).toBe(403)
    expect(await res.json()).toEqual({ error: 'K8S_NODE_QUOTA' })
  })
  it('leaves any other answer as it is, without asking who calls', async () => {
    const other = Response.json({ error: 'connection_busy' }, { status: 409 })
    expect(await quotaResponseForCaller(other)).toBe(other)
    expect(providerMock).not.toHaveBeenCalled()
  })
})

describe('usageForCaller', () => {
  it('gives the figures to a provider-side caller', async () => {
    expect(await usageForCaller({ licensed: 50, used: 42 })).toEqual({ licensed: 50, used: 42 })
  })
  it('gives a tenant caller only whether the licence is full', async () => {
    providerMock.mockResolvedValue(denied())
    expect(await usageForCaller({ licensed: 50, used: 42 })).toEqual({ full: false })
    expect(await usageForCaller({ licensed: 50, used: 50 })).toEqual({ full: true })
    expect(await usageForCaller({ licensed: 0, used: 0 })).toEqual({ full: true })
  })
})
