import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ denied: null as Response | null, deniedOn: null as string | null, load: vi.fn(), ownerPrisma: vi.fn(async (..._a: unknown[]) => 'owner-client') }))

vi.mock('@/lib/rbac', () => ({ checkPermission: async (_p: string, type?: string, id?: string) => (type === 'connection' && id === h.deniedOn ? new Response(null, { status: 403 }) : h.denied), PERMISSIONS: { AUTOMATION_EXECUTE: 'automation.execute' } }))
vi.mock('@/lib/connections/ownerPrisma', () => ({ getConnectionOwnerPrisma: (...a: unknown[]) => h.ownerPrisma(...a) }))
vi.mock('@/lib/orchestrator/sshCredentials', () => ({ loadOrchestratorSshAccess: (...a: unknown[]) => h.load(...a) }))

import { loadRelaySshAccess, readRollingRelayRequest } from './relayRequest'

const request = (body: unknown) => new Request('http://x/api', { method: 'POST', body: JSON.stringify(body) })

beforeEach(() => { h.denied = null; h.deniedOn = null; h.load.mockReset() })

describe('readRollingRelayRequest', () => {
  it('returns the body and the connection', async () => {
    expect(await readRollingRelayRequest(request({ connection_id: 'c1', config: {} }))).toEqual({ body: { connection_id: 'c1', config: {} }, connectionId: 'c1' })
  })

  it('answers the permission refusal as it is', async () => {
    h.denied = new Response(null, { status: 403 })
    const r = await readRollingRelayRequest(request({ connection_id: 'c1' }))
    expect('response' in r && r.response.status).toBe(403)
  })

  it('refuses a cluster the caller may not run updates on', async () => {
    h.deniedOn = 'c2'
    const r = await readRollingRelayRequest(request({ connection_id: 'c2' }))
    expect('response' in r && r.response.status).toBe(403)
    expect('response' in await readRollingRelayRequest(request({ connection_id: 'c1' }))).toBe(false)
  })

  it('refuses a request without a connection, and one with free-form commands', async () => {
    for (const body of [{}, { connection_id: 'c1', config: { post_update_commands: ['id'] } }]) {
      const r = await readRollingRelayRequest(request(body))
      expect('response' in r && r.response.status).toBe(400)
    }
  })
})

describe('loadRelaySshAccess', () => {
  it('returns the access of a known connection', async () => {
    const access = { sshEnabled: true, credentials: null, overrides: {} }
    h.load.mockResolvedValue(access)
    expect(await loadRelaySshAccess('c1')).toEqual({ access })
    // The right to run updates is checked on that connection before its credentials are read.
    expect(h.ownerPrisma).toHaveBeenCalledWith('c1', 'automation.execute')
    expect(h.load).toHaveBeenCalledWith('owner-client', 'c1')
  })

  it('answers 404 for an unknown connection and 500 when a key cannot be decrypted', async () => {
    h.load.mockResolvedValue(null)
    let r = await loadRelaySshAccess('c1')
    expect('response' in r && r.response.status).toBe(404)
    h.load.mockRejectedValue(new Error('bad key'))
    r = await loadRelaySshAccess('c1')
    expect('response' in r && r.response.status).toBe(500)
    expect('response' in r && JSON.stringify(await r.response.json())).not.toContain('bad key')
  })
})
