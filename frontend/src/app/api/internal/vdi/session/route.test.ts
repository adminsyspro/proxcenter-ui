import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ heartbeat: vi.fn(async () => 1), end: vi.fn(async () => true), ended: vi.fn(async (_ids: string[]) => [] as Array<{ id: string; reason: string }>) }))
vi.mock('@/lib/vdi/sessions', () => ({ heartbeatVdiSessions: m.heartbeat, endVdiSession: m.end, endedVdiSessions: m.ended, VDI_SESSION_CLOSE_REASONS: ['closed', 'upstream_error', 'lost', 'disconnected', 'replaced'] }))

import { POST } from './route'

const ok = { 'X-Internal-Caller': 'proxcenter-ws-proxy', 'X-Internal-Secret': 'vdi-secret' }
const req = (body: unknown, headers: Record<string, string> = ok) =>
  new Request('http://localhost/api/internal/vdi/session', { method: 'POST', headers, body: JSON.stringify(body) })

beforeEach(() => {
  m.heartbeat.mockClear(); m.end.mockClear(); m.ended.mockClear()
  process.env.APP_SECRET = 'vdi-secret'
})

describe('POST /api/internal/vdi/session', () => {
  it('refuses a caller without the shared secret', async () => {
    const res = await POST(req({ action: 'end', vdiSessionId: 's1' }, { 'X-Internal-Caller': 'proxcenter-ws-proxy' }))
    expect(res.status).toBe(403)
    expect(m.end).not.toHaveBeenCalled()
  })

  it('records a heartbeat', async () => {
    const res = await POST(req({ action: 'heartbeat', vdiSessionIds: ['s1', 's2'] }))
    expect(res.status).toBe(200)
    expect(m.heartbeat).toHaveBeenCalledWith(['s1', 's2'])
  })

  it('answers the reported sessions already ended, with their end reason, for ws-proxy to close their streams', async () => {
    m.ended.mockResolvedValueOnce([{ id: 's2', reason: 'replaced' }, { id: 's3', reason: 'lost' }])
    const res = await POST(req({ action: 'heartbeat', vdiSessionIds: ['s1', 's2', 's3'] }))
    expect(await res.json()).toEqual({ alive: 1, ended: [{ id: 's2', reason: 'replaced' }, { id: 's3', reason: 'lost' }] })
    expect(m.ended).toHaveBeenCalledWith(['s1', 's2', 's3'])
  })

  it('ends a session with a known reason only', async () => {
    expect((await POST(req({ action: 'end', vdiSessionId: 's1', reason: 'closed' }))).status).toBe(200)
    expect(m.end).toHaveBeenCalledWith('s1', 'closed')
    expect((await POST(req({ action: 'end', vdiSessionId: 's1', reason: '<script>' }))).status).toBe(400)
  })

  it('rejects an unknown action or a malformed body', async () => {
    expect((await POST(req({ action: 'delete' }))).status).toBe(400)
    expect((await POST(req({ action: 'heartbeat', vdiSessionIds: 'x' }))).status).toBe(400)
  })
})
