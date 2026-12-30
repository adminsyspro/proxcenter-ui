import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute } from '@/__tests__/setup/route-test'

const m = vi.hoisted(() => ({ provider: vi.fn(), permission: vi.fn(), usage: vi.fn(), count: vi.fn(), reset: vi.fn(), audit: vi.fn() }))
vi.mock('@/lib/tenant', () => ({ requireProviderTenant: m.provider }))
vi.mock('@/lib/rbac', () => ({ checkPermission: m.permission, PERMISSIONS: { ADMIN_SETTINGS: 'admin.settings' } }))
vi.mock('@/lib/license/usage/read', () => ({ licenceUsage: m.usage, countNow: m.count }))
vi.mock('@/lib/license/usage/store', () => ({ resetHighest: m.reset }))
vi.mock('@/lib/audit', () => ({ audit: m.audit }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_spec: unknown, h: unknown) => h }))

const { GET } = await import('../[kind]/route')
const { POST } = await import('../[kind]/reset/route')
const ask = (route: typeof GET, kind: string, scope?: string) => callRoute(route, { params: { kind }, searchParams: scope ? { scope } : {} })
const no = () => new Response('no', { status: 403 })

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.provider.mockResolvedValue(null)
  m.permission.mockResolvedValue(null)
  m.usage.mockResolvedValue({ now: 3 })
  m.count.mockResolvedValue({ now: 3 })
  m.reset.mockResolvedValue({ before: 9, now: 3 })
})

describe('/api/v1/license/usage/{kind}', () => {
  it('is for the provider with the right on the licences, both to read and to reset', async () => {
    for (const route of [GET, POST]) {
      m.provider.mockResolvedValueOnce(no())
      expect((await ask(route, 'vdi')).status).toBe(403)
      m.permission.mockResolvedValueOnce(no())
      expect((await ask(route, 'vdi')).status).toBe(403)
    }
    expect(m.permission).toHaveBeenCalledWith('admin.settings')
    for (const f of [m.usage, m.count, m.reset]) expect(f).not.toHaveBeenCalled()
  })
  it('reads the licence named', async () => {
    const res = await ask(GET, 'proxmox', 'msp')
    expect(await res.json()).toEqual({ data: { now: 3 } })
    expect(m.usage).toHaveBeenCalledWith('proxmox', 'msp')
  })
  it('answers 404 for a kind or a licence that does not exist', async () => {
    m.usage.mockResolvedValue(null)
    m.count.mockResolvedValue(null)
    for (const route of [GET, POST]) for (const kind of ['cpu', 'vdi']) expect((await ask(route, kind)).status).toBe(404)
    expect(m.reset).not.toHaveBeenCalled()
  })
  it('resets the highest level and journals what it was', async () => {
    expect(await (await ask(POST, 'proxmox', 'primary')).json()).toEqual({ data: { highest: 3 } })
    expect(m.reset).toHaveBeenCalledWith('proxmox', 'primary', 3)
    expect(m.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'license.usage.reset', details: { kind: 'proxmox', scope: 'primary', before: 9, now: 3 } }))
  })
})
