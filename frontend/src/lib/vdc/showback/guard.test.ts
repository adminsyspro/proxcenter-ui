/**
 * Showback gates (roadmap#286): licence, provider tenant, then the permission;
 * a token restricted to some connections values only those.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ feature: vi.fn(), provider: vi.fn(), permission: vi.fn(), visible: vi.fn(), creator: vi.fn() }))

vi.mock('@/lib/auth/requireEnterprise', () => ({ requireFeature: m.feature }))
vi.mock('@/lib/tenant', () => ({ requireProviderTenant: m.provider }))
vi.mock('@/lib/rbac', () => ({ checkPermission: m.permission, PERMISSIONS: { REPORTS_VIEW: 'reports.view', ADMIN_SETTINGS: 'admin.settings', ADMIN_SETTINGS_VIEW: 'admin.settings.view' } }))
vi.mock('@/lib/api-tokens/scope', () => ({ resolveVisibleConnectionIds: m.visible }))
vi.mock('@/lib/api-tokens/creatorCheck', () => ({ creatorStillHoldsPermission: m.creator }))

import { requireShowbackRead, requireShowbackSettings, visibleConnectionIds } from './guard'

const no = (status: number) => new Response('no', { status })

beforeEach(() => {
  vi.clearAllMocks()
  m.feature.mockResolvedValue(null)
  m.provider.mockResolvedValue(null)
  m.permission.mockResolvedValue(null)
  m.creator.mockResolvedValue(true)
})

describe('showback gates', () => {
  it('lets a licensed provider through with the right permission', async () => {
    expect(await requireShowbackRead({ kind: 'session', tenantId: 'default' } as any)).toBeNull()
    expect(m.feature).toHaveBeenCalledWith('showback')
    expect(m.permission.mock.calls.map(c => c[0])).toEqual(['reports.view', 'admin.settings.view'])
    expect(await requireShowbackSettings()).toBeNull()
    expect(m.permission).toHaveBeenLastCalledWith('admin.settings')
  })

  it('stops at the licence, then the tenant, then the permission', async () => {
    m.feature.mockResolvedValueOnce(no(403))
    expect((await requireShowbackRead(undefined))?.status).toBe(403)
    expect(m.provider).not.toHaveBeenCalled()

    m.provider.mockResolvedValueOnce(no(404))
    expect((await requireShowbackRead(undefined))?.status).toBe(404)
    expect(m.permission).not.toHaveBeenCalled()

    m.permission.mockResolvedValueOnce(no(403))
    expect((await requireShowbackSettings())?.status).toBe(403)
  })

  it('asks a session for the global settings read too', async () => {
    // reports.view held on one connection only: not enough to read every tenant's costs.
    m.permission.mockImplementation(async (key: string) => (key === 'admin.settings.view' ? no(403) : null))
    expect((await requireShowbackRead({ kind: 'session', tenantId: 'default' } as any))?.status).toBe(403)
    expect((await requireShowbackRead(undefined))?.status).toBe(403)
  })

  it('asks the creator of a token for the global settings read, at each call', async () => {
    const token = { kind: 'token', tokenId: 'tok-1', tenantId: 'default', creatorUserId: 'u-1', connectionIds: null } as any
    expect(await requireShowbackRead(token)).toBeNull()
    expect(m.creator).toHaveBeenCalledWith(
      { tokenId: 'tok-1', tenantId: 'default', creatorUserId: 'u-1', serviceAccountId: null, connectionIds: null },
      'admin.settings.view',
    )
    // The token carries reports.view only: its own permissions are not asked for the settings read.
    expect(m.permission.mock.calls.map(c => c[0])).toEqual(['reports.view'])

    // A token manager without the right, or a creator who lost it since.
    m.creator.mockResolvedValue(false)
    expect((await requireShowbackRead(token))?.status).toBe(403)
    // A failing check denies, and so does a token without an id.
    m.creator.mockRejectedValue(new Error('db down'))
    expect((await requireShowbackRead(token))?.status).toBe(403)
    m.creator.mockResolvedValue(true)
    expect((await requireShowbackRead({ ...token, tokenId: undefined, creatorUserId: undefined }))?.status).toBe(403)
  })

  it('narrows a restricted token to its connections; a session and an unrestricted token read all the history', async () => {
    m.visible.mockResolvedValue(new Set(['conn-1']))

    expect(await visibleConnectionIds({ kind: 'token', tenantId: 'default', connectionIds: ['conn-1', 'gone'] } as any)).toEqual(['conn-1'])
    // Null, not the connections that still exist: the history of a deleted connection stays in.
    expect(await visibleConnectionIds({ kind: 'token', tenantId: 'default', connectionIds: null } as any)).toBeNull()
    expect(await visibleConnectionIds({ kind: 'session', tenantId: 'default' } as any)).toBeNull()
    expect(await visibleConnectionIds(undefined)).toBeNull()
  })
})
