// A rolling update, or its preflight, forwards the fields it knows: the
// connection checked is the one updated, and the SSH access is the server's.
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { callRoute } from '@/__tests__/setup/route-test'

const h = vi.hoisted(() => ({ load: vi.fn() }))

vi.mock('@/lib/connections/ownerPrisma', () => ({ getConnectionOwnerPrisma: async () => ({}) }))
vi.mock('@/lib/orchestrator/sshCredentials', () => ({ loadOrchestratorSshAccess: (...a: unknown[]) => h.load(...a) }))
vi.mock('@/lib/tenant', () => ({ getCurrentTenantId: vi.fn(), getTenantConnectionIds: vi.fn() }))
vi.mock('@/lib/rbac', () => ({ checkPermission: async () => null, PERMISSIONS: { AUTOMATION_VIEW: 'automation.view', AUTOMATION_EXECUTE: 'automation.execute' } }))
vi.mock('@/lib/orchestrator/headers', () => ({ orchestratorHeaders: (extra: Record<string, string> = {}) => extra }))
vi.mock('@/lib/audit/withAudit', () => ({ withAudit: (_o: unknown, handler: unknown) => handler }))

const fetchMock = vi.fn(async (..._args: any[]) => ({ ok: true, status: 200, json: async () => ({}) }))
vi.stubGlobal('fetch', fetchMock)

const credentials = { sshPort: 22 }

beforeEach(() => {
  vi.clearAllMocks()
  h.load.mockResolvedValue({ sshEnabled: true, credentials, overrides: {} })
})

describe.each([['launch', './route'], ['preflight', './preflight/route']])('POST rolling update %s', (_label, path) => {
  const post = async (body: any) => callRoute((await import(path)).POST as any, { method: 'POST', body })

  it.each([
    { connection_id: 'own', Connection_ID: 'foreign', config: {} },
    { connection_id: 'own', config: {}, CONFIG: { auto_reboot: true } },
    { connection_id: 'own', config: { auto_reboot: false, Auto_Reboot: true } },
  ])('refuses another spelling of a field %#', async body => {
    expect((await post(body)).status).toBe(400)
    expect(h.load).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('sends the SSH access of the server, never the one of the body', async () => {
    const config = { auto_reboot: true, node_order: ['pve1'] }
    await post({ connection_id: 'own', extra: 1, config: { ...config, ssh_overrides: { pve1: { address: '192.0.2.1' } }, SSH_Overrides: {}, ssh_credentials: { sshUser: 'x' }, pbs: {} } })
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ connection_id: 'own', config: { ...config, ssh_credentials: credentials } })
  })
})
