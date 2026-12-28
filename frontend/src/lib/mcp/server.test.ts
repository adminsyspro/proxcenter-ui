import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ usableTools: vi.fn() }))
vi.mock('./callTool', () => ({ callTool: vi.fn(), usableTools: h.usableTools }))

import { INSTRUCTIONS, NO_TOOL_INSTRUCTIONS, serveMcp } from './server'

const TOOL = { name: 'list_hosts', description: 'Hosts', parameters: { type: 'object', properties: {} } }

async function ask(method: string, params?: unknown) {
  const res = await serveMcp(
    new Request('http://localhost/api/v1/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-06-18' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
    { kind: 'token', tenantId: 'default', tokenId: 'tok', connectionIds: null },
  )
  return res.text()
}
const initialize = () => ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } })

beforeEach(() => {
  h.usableTools.mockReset().mockResolvedValue([TOOL])
})

describe('serveMcp', () => {
  it('explains a token that opens no tool, and only that one', async () => {
    expect(await initialize()).toContain(INSTRUCTIONS)
    h.usableTools.mockResolvedValue([])
    const text = await initialize()
    expect(text).toContain(NO_TOOL_INSTRUCTIONS)
    expect(text).not.toContain(INSTRUCTIONS)
  })

  it('keeps an internal error in the log, and still greets the client', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.usableTools.mockRejectedValue(new Error('connect ECONNREFUSED postgres://pxc:secret@10.0.0.9'))
    const list = await ask('tools/list')

    expect(list).toContain('could not be listed')
    expect(list).not.toContain('secret')
    expect(await initialize()).toContain(INSTRUCTIONS)
    expect(log).toHaveBeenCalledTimes(2)
    log.mockRestore()
  })
})
