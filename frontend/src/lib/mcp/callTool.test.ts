import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  audit: vi.fn(),
  held: vi.fn<(token: any, scope: string) => Promise<boolean>>(),
  snapshot: vi.fn(),
  invoke: vi.fn(),
}))

vi.mock('@/lib/audit', () => ({ audit: h.audit }))
vi.mock('@/lib/api-tokens/creatorCheck', () => ({ creatorStillHolds: h.held }))
vi.mock('@/lib/tools/snapshot', () => ({ collectInventorySnapshot: h.snapshot }))
vi.mock('@/lib/ceph/tenantGuard', () => ({ cephAllowedForCaller: async () => true }))
vi.mock('@/lib/tools/invoke', () => ({ invokeTool: h.invoke }))

import type { Principal } from '@/lib/auth/principal'

import { _resetToolBudgets, TOOL_CALLS_BURST } from './budget'
import { callTool, MAX_RESULT_CHARS, usableTools } from './callTool'

const token = (over: Partial<Principal> = {}): Principal => ({
  kind: 'token',
  tenantId: 'default',
  tokenId: 'tok',
  creatorUserId: 'u1',
  serviceAccountId: null,
  scopes: ['mcp:use', 'vms:read'],
  connectionIds: null,
  ...over,
})

beforeEach(() => {
  _resetToolBudgets()
  h.audit.mockReset()
  h.held.mockReset().mockResolvedValue(true)
  h.snapshot.mockReset().mockResolvedValue({ clusters: [] })
  h.invoke.mockReset().mockResolvedValue({ ok: true, value: { guests: [] } })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => vi.unstubAllEnvs())

const lastAudit = () => h.audit.mock.calls.at(-1)?.[0]

describe('usableTools', () => {
  it('shows only the tools whose every scope the token carries', async () => {
    const names = async (scopes: string[]) => (await usableTools(token({ scopes }))).map(t => t.name)

    expect(await names(['mcp:use'])).toEqual([])
    expect(await names(['mcp:use', 'vms:read'])).toEqual(['list_guests', 'rank_guest_hardware', 'get_vdc_quotas', 'get_guest_hardware'])
    expect(await names(['mcp:use', 'storage:read'])).toEqual([])
    expect(await names(['mcp:use', 'storage:read', 'nodes:read'])).toEqual(expect.arrayContaining(['rank_storage', 'forecast_capacity']))
  })

  it('checks every scope against a service account, and drops what it lost', async () => {
    h.held.mockImplementation(async (_t, scope) => scope !== 'nodes:read')
    const names = (await usableTools(token({ serviceAccountId: 'sa', scopes: ['mcp:use', 'vms:read', 'nodes:read'] }))).map(t => t.name)

    expect(names).toContain('list_guests')
    expect(names).not.toContain('list_hosts')
    expect(names).not.toContain('simulate_migration')
  })
})

describe('callTool', () => {
  it('answers the tool and writes one row', async () => {
    expect(await callTool(token(), 'list_guests', { limit: 5 })).toEqual({ text: '{"guests":[]}', isError: false })
    expect(h.audit).toHaveBeenCalledTimes(1)
    expect(lastAudit()).toMatchObject({
      action: 'apitoken.mcp_call',
      status: 'success',
      apiTokenId: 'tok',
      details: { tool: 'list_guests', outcome: 'ok', arguments: { limit: '5' } },
    })
  })

  it.each([
    ['a scope the token lacks', 'list_hosts', 'not-allowed'],
    ['a tool that does not exist', 'delete_everything', 'unknown-tool'],
    ['a catalog tool MCP leaves out', 'get_health_trend', 'unknown-tool'],
    ['an Object.prototype name', 'constructor', 'unknown-tool'],
  ])('refuses %s without reading the inventory', async (_label, name, outcome) => {
    expect((await callTool(token(), name, {})).isError).toBe(true)
    expect(h.snapshot).not.toHaveBeenCalled()
    expect(h.invoke).not.toHaveBeenCalled()
    expect(lastAudit()).toMatchObject({ status: 'failure', details: { outcome } })
  })

  it('refuses a tool whose right the account lost, even called by name', async () => {
    h.held.mockResolvedValue(false)
    expect((await callTool(token({ serviceAccountId: 'sa' }), 'list_guests', {})).isError).toBe(true)
    expect(h.invoke).not.toHaveBeenCalled()
  })

  it('never passes for complete an answer that lost a read to the budget', async () => {
    h.invoke.mockImplementation(async (_tool, _args, ctx) => {
      try {
        ctx.pveBudget.reserve('c1', 1_000)
      } catch {
        // A tool that degrades on a failed read.
      }

      return { ok: true, value: { ceph: 'none' } }
    })
    const answer = await callTool(token(), 'list_guests', {})

    expect(answer).toMatchObject({ isError: true })
    expect(answer.text).toMatch(/Try again in \d+ s/)
    expect(lastAudit()).toMatchObject({ details: { outcome: 'budget' } })
  })

  it('holds back a token calling without a pause, with one audit row for its refusals', async () => {
    for (let i = 0; i < TOOL_CALLS_BURST; i++) await callTool(token(), 'list_guests', {})
    h.audit.mockClear()
    h.invoke.mockClear()
    const answers = await Promise.all(Array.from({ length: 20 }, () => callTool(token(), 'list_guests', {})))

    expect(answers.every(a => a.isError && a.text.includes('Try again in'))).toBe(true)
    expect(h.invoke).not.toHaveBeenCalled()
    expect(h.audit).toHaveBeenCalledTimes(1)
  })

  it('tells the tools their answer leaves ProxCenter', async () => {
    await callTool(token(), 'list_guests', {})
    expect(h.invoke.mock.calls[0][2]).toMatchObject({ external: true, cephVisible: true })
  })

  it('passes a scope refusal on, but no detail of a failure', async () => {
    h.invoke.mockResolvedValue({ ok: false, error: 'out-of-scope', message: 'No guest matches "x".' })
    expect((await callTool(token(), 'list_guests', {})).text).toBe('No guest matches "x".')

    h.invoke.mockResolvedValue({ ok: false, error: 'failed', message: 'connect ECONNREFUSED 10.0.0.5:8006' })
    const failed = await callTool(token(), 'list_guests', {})
    expect(failed.isError).toBe(true)
    expect(failed.text).not.toContain('10.0.0.5')

    h.snapshot.mockRejectedValue(new Error('password=secret'))
    expect((await callTool(token(), 'list_guests', {})).text).not.toContain('secret')
  })

  it('cuts an oversized answer and says so, and keeps the arguments short in the row', async () => {
    h.invoke.mockResolvedValue({ ok: true, value: 'x'.repeat(MAX_RESULT_CHARS * 2) })
    const answer = await callTool(token(), 'list_guests', { guest: 'y'.repeat(5_000) })

    expect(answer.text.length).toBeLessThan(MAX_RESULT_CHARS + 200)
    expect(answer.text).toContain('[cut:')
    expect(lastAudit().details.arguments.guest).toHaveLength(200)
  })

  it('gives links that open from outside ProxCenter, or none', async () => {
    h.invoke.mockResolvedValue({ ok: true, value: { pools: [{ name: 'p', cockpitLink: '/storage/ceph?conn=c1' }] } })
    vi.stubEnv('APP_URL', '')
    vi.stubEnv('NEXTAUTH_URL', 'https://pxc.example.com/')
    expect((await callTool(token(), 'list_guests', {})).text).toContain('"cockpitLink":"https://pxc.example.com/storage/ceph?conn=c1"')

    vi.stubEnv('NEXTAUTH_URL', '')
    expect((await callTool(token(), 'list_guests', {})).text).toBe('{"pools":[{"name":"p"}]}')
  })

  it('answers even when the audit cannot be written', async () => {
    h.audit.mockRejectedValue(new Error('db down'))
    expect((await callTool(token(), 'list_guests', {})).isError).toBe(false)
  })
})
