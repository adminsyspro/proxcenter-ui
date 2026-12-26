import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute } from '@/__tests__/setup/route-test'

const { orchestratorFetchMock } = vi.hoisted(() => ({ orchestratorFetchMock: vi.fn() }))

vi.mock('@/lib/orchestrator', () => ({ orchestratorFetch: orchestratorFetchMock }))
vi.mock('@/lib/tenant', () => ({ requireProviderTenant: async () => null }))
vi.mock('@/lib/rbac', () => ({ checkPermission: async () => null, PERMISSIONS: { ADMIN_SETTINGS: 'admin.settings' } }))
vi.mock('@/lib/audit', () => ({ audit: vi.fn(async () => 'audit-id') }))

import { PUT } from './route'

const saved = { smtp_host: 'smtp.lab', smtp_port: 587, smtp_user: 'svc', skip_verify: false }
const put = (body: unknown) => callRoute(PUT as any, { method: 'PUT', body: body as any })
const written = () => orchestratorFetchMock.mock.calls.filter(([, init]) => init?.method === 'PUT')

beforeEach(() => {
  orchestratorFetchMock.mockReset().mockImplementation(async (_path: string, init?: { method?: string }) => (init?.method === 'PUT' ? {} : { email: saved }))
})

describe('PUT notification settings: the saved SMTP password and its server', () => {
  it('saves without the password while the server is the same', async () => {
    expect((await put({ email: { ...saved, smtp_host: 'SMTP.lab', smtp_password: '' } })).status).toBe(200)
    expect(written()).toHaveLength(1)
  })

  it.each([
    ['another host', { smtp_host: 'other.example' }],
    ['another port', { smtp_port: 2525 }],
    ['certificate checks turned off', { skip_verify: true }],
  ])('asks for the password again for %s', async (_what, change) => {
    const res = await put({ email: { ...change, smtp_password: '' } })
    expect(res.status).toBe(400)
    expect((await res.json()).code).toBe('secret_retype_required')
    expect(written()).toHaveLength(0)

    expect((await put({ email: { ...change, smtp_password: 'typed' } })).status).toBe(200)
  })

  it('needs none for a server without an account, but does once an account is set', async () => {
    expect((await put({ email: { smtp_host: 'other.example', smtp_user: '' } })).status).toBe(200)

    orchestratorFetchMock.mockImplementation(async (_path: string, init?: { method?: string }) =>
      (init?.method === 'PUT' ? {} : { email: { ...saved, smtp_host: 'other.example', smtp_user: '' } }))
    expect((await put({ email: { smtp_user: 'svc' } })).status).toBe(400)
  })

  it('leaves the other settings alone', async () => {
    expect((await put({ enable_alerts: true })).status).toBe(200)
    expect(orchestratorFetchMock).toHaveBeenCalledTimes(1)
  })
})
