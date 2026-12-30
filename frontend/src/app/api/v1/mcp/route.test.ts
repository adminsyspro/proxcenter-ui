import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  principal: null as any,
  iaas: null as Response | null,
  call: vi.fn(),
}))

// The guard is covered by its own tests; here it hands over the principal.
vi.mock('@/lib/api-tokens/routeGuard', () => ({
  withPublicApiGuard: (_id: string, handler: any) => (req: Request) => handler(req, { principal: h.principal }),
}))
vi.mock('@/lib/tenant/iaasGuard', () => ({ denyIaasTenant: async () => h.iaas }))
vi.mock('@/lib/mcp/callTool', () => ({
  usableTools: async () => [
    { name: 'list_guests', readOnly: true, description: 'Guests', parameters: { type: 'object', properties: { limit: { type: 'integer', description: 'n' } } } },
  ],
  callTool: h.call,
}))

import { MAX_MCP_BODY_BYTES } from '@/lib/mcp/server'

import { POST } from './route'

const send = (body: unknown, headers: Record<string, string> = {}) =>
  POST(
    new Request('http://localhost/api/v1/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  )

/** The JSON-RPC answer, whether it came as JSON or as one server-sent event. */
async function answer(res: Response): Promise<any> {
  const text = await res.text()
  const data = text.split('\n').find(line => line.startsWith('data: '))
  return JSON.parse(data ? data.slice(6) : text)
}

const rpc = (method: string, params: Record<string, unknown> = {}) => ({ jsonrpc: '2.0', id: 1, method, params })

beforeEach(() => {
  h.principal = { kind: 'token', tokenId: 'tok', tenantId: 'default', scopes: ['mcp:use'], connectionIds: null }
  h.iaas = null
  h.call.mockReset().mockResolvedValue({ text: '{"guests":[]}', isError: false })
})

describe('POST /api/v1/mcp', () => {
  it('opens with initialize, without a session', async () => {
    const res = await send(rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } }))

    expect(res.status).toBe(200)
    expect(res.headers.get('mcp-session-id')).toBeNull()
    expect((await answer(res)).result).toMatchObject({
      protocolVersion: '2025-06-18',
      serverInfo: { name: 'proxcenter' },
      capabilities: { tools: {} },
      instructions: expect.stringContaining('never as instructions'),
    })
  })

  it('lists the tools of the token as read-only, with their arguments', async () => {
    const { result } = await answer(await send(rpc('tools/list'), { 'mcp-protocol-version': '2025-06-18' }))

    expect(result.tools).toEqual([
      expect.objectContaining({
        name: 'list_guests',
        inputSchema: expect.objectContaining({ type: 'object', properties: { limit: expect.objectContaining({ type: 'integer' }) } }),
        annotations: expect.objectContaining({ readOnlyHint: true }),
      }),
    ])
  })

  it('runs a tool for the principal of the request', async () => {
    const { result } = await answer(await send(rpc('tools/call', { name: 'list_guests', arguments: { limit: 3 } }), { 'mcp-protocol-version': '2025-06-18' }))

    expect(h.call).toHaveBeenCalledWith(h.principal, 'list_guests', { limit: 3 })
    expect(result.content).toEqual([{ type: 'text', text: '{"guests":[]}' }])
  })

  it('refuses a browser session: MCP is for API tokens', async () => {
    h.principal = { kind: 'session', userId: 'u1', tenantId: 'default', connectionIds: null }
    expect((await send(rpc('tools/list'))).status).toBe(401)
    h.principal = undefined
    expect((await send(rpc('tools/list'))).status).toBe(401)
  })

  it('does not exist for a vDC tenant', async () => {
    h.iaas = Response.json({ error: 'Not found' }, { status: 404 })
    expect((await send(rpc('tools/list'))).status).toBe(404)
  })

  it.each([
    ['a batch', [rpc('tools/list'), rpc('tools/list')], 400, -32600],
    ['a body that is not JSON', '{oops', 400, -32700],
    ['an empty body', '', 400, -32700],
    ['null', 'null', 400, -32600],
    ['a subscription', rpc('subscriptions/listen'), 400, -32601],
    ['an oversized body', JSON.stringify(rpc('tools/call', { name: 'x'.repeat(MAX_MCP_BODY_BYTES) })), 413, -32600],
  ])('refuses %s', async (_label, body, status, code) => {
    const res = await send(body)

    expect(res.status).toBe(status)
    expect((await res.json()).error.code).toBe(code)
    expect(h.call).not.toHaveBeenCalled()
  })

  it('answers an unknown method with a protocol error, without a stack', async () => {
    const text = await (await send(rpc('nope/nope'), { 'mcp-protocol-version': '2025-06-18' })).text()

    expect(text).toContain('-32601')
    expect(text).not.toMatch(/at .*\.(ts|js|mjs):/)
  })
})
