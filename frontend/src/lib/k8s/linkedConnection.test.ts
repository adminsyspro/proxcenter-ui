import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ conn: vi.fn(), perm: vi.fn() }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionByIdOrNull: (...a: unknown[]) => m.conn(...a) }))
vi.mock('@/lib/rbac', () => ({ PERMISSIONS: { CONNECTION_VIEW: 'connection.view' }, checkPermission: (...a: unknown[]) => m.perm(...a) }))

import { linkableConnection } from './linkedConnection'

beforeEach(() => {
  m.conn.mockReset().mockResolvedValue({ id: 'conn-a' })
  m.perm.mockReset().mockResolvedValue(null)
})

describe('linkableConnection', () => {
  it('accepts a connection of the tenant the caller may view', async () => {
    expect(await linkableConnection('t1', 'conn-a')).toEqual({ ok: true, id: 'conn-a' })
    expect(m.conn).toHaveBeenCalledWith('conn-a', 't1')
    expect(m.perm).toHaveBeenCalledWith('connection.view', 'connection', 'conn-a')
  })

  it('unlinks with null or an empty string, without asking anything', async () => {
    expect(await linkableConnection('t1', null)).toEqual({ ok: true, id: null })
    expect(await linkableConnection('t1', '')).toEqual({ ok: true, id: null })
    expect(m.conn).not.toHaveBeenCalled()
  })

  it('refuses a connection that is not the tenant\'s, one the caller may not view, and anything that is not an id', async () => {
    m.conn.mockResolvedValue(null)
    expect(await linkableConnection('t1', 'conn-of-another-tenant')).toEqual({ ok: false })
    m.conn.mockResolvedValue({ id: 'conn-a' })
    m.perm.mockResolvedValue(new Response(null, { status: 403 }))
    expect(await linkableConnection('t1', 'conn-a')).toEqual({ ok: false })
    for (const bad of [42, {}, ['conn-a'], true, 'x'.repeat(200)]) expect(await linkableConnection('t1', bad)).toEqual({ ok: false })
    m.conn.mockRejectedValue(new Error('db'))
    m.perm.mockResolvedValue(null)
    expect(await linkableConnection('t1', 'conn-a')).toEqual({ ok: false })
  })
})
