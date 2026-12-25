/**
 * roadmap#285: whose VM a VMID is, asked of Proxmox itself, and the turns of
 * the commands of one guest agent.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ pve: vi.fn<(...a: any[]) => Promise<any>>(), guests: vi.fn<() => Promise<any>>(), update: vi.fn<(...a: any[]) => Promise<any>>() }))
vi.mock('@/lib/db/prisma', () => ({ prisma: { vdiDesktop: { updateMany: m.update } } }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: (_conn: unknown, path: string, init: any) => m.pve(path, init) }))
vi.mock('./reconcilerRuntime', () => ({ readGuests: m.guests }))

const { _agentTurns, inAgentTurn, ownVm } = await import('./desktopVm')

const desktop = { id: 'd1', vmid: 28601, node: 'pve1', name: 'vdi-1' }
const never = new AbortController().signal
const own = (signal = never) => ownVm({ id: 'c1' } as any, 'c1', desktop, signal)
const gone = (node: string) => new Error(`PVE 500 /x: Configuration file 'nodes/${node}/qemu-server/28601.conf' does not exist`)

beforeEach(() => {
  vi.restoreAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  m.pve.mockReset()
  m.guests.mockReset().mockResolvedValue(new Map())
  m.update.mockReset().mockResolvedValue({ count: 1 })
})

describe('ownVm', () => {
  /** Proxmox with the VM on `node`, under `name`. */
  const cluster = (node: string, name = 'vdi-1') => m.pve.mockImplementation(async path => {
    if (path.startsWith('/cluster/resources')) return [{ vmid: 28601, type: 'qemu', node, name: 'vdi-1' }]
    if (path === `/nodes/${node}/qemu/28601/status/current`) return { name, status: 'running', uptime: 42 }
    throw gone('pve1')
  })

  it('says where the VM is, its state and since when it is up', async () => {
    cluster('pve1')
    expect(await own()).toEqual({ own: true, node: 'pve1', status: 'running', uptime: 42 })
    expect(m.pve).toHaveBeenCalledTimes(1)
    expect(m.update).not.toHaveBeenCalled()
  })

  it('follows a VM that moved, and stores its node', async () => {
    cluster('pve2')
    expect(await own()).toMatchObject({ own: true, node: 'pve2' })
    expect(m.update).toHaveBeenCalledWith({ where: { id: 'd1' }, data: { node: 'pve2' } })
  })

  it('checks the name on the new node too, not in the list of the cluster', async () => {
    cluster('pve2', 'other-tenant-db')
    expect(await own()).toEqual({ own: false, foreign: true })
    expect(m.update).not.toHaveBeenCalled()
  })

  it('is no proof when the VM is nowhere, or when the node only failed to answer', async () => {
    m.pve.mockImplementation(async path => { if (path.startsWith('/cluster')) return []; throw gone('pve1') })
    expect(await own()).toEqual({ own: false, foreign: false })
    m.pve.mockReset().mockRejectedValue(new Error('PVE 596 /x: Connection timed out'))
    expect(await own()).toEqual({ own: false, foreign: false })
    expect(m.pve).toHaveBeenCalledTimes(1)
  })

  it('does not wait for an inventory that hangs', async () => {
    cluster('pve1')
    m.guests.mockReturnValue(new Promise(() => {}))
    vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort(new DOMException('late', 'TimeoutError')))
    expect(await own()).toMatchObject({ own: true, node: 'pve1' })
  })

  it('ends with its signal', async () => {
    const left = new AbortController()
    m.pve.mockImplementation((_p, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))))
    const answer = own(left.signal)
    setTimeout(() => left.abort(), 5)
    expect(await answer).toEqual({ own: false, foreign: false })
  })
})

describe('inAgentTurn', () => {
  const held = () => {
    let end!: () => void
    let fail!: (e: Error) => void
    const work = new Promise<void>((resolve, reject) => { end = resolve; fail = reject })
    return { work, end, fail }
  }

  it('runs one work at a time on a desktop, in the order asked, and not across desktops', async () => {
    const first = held()
    const order: string[] = []
    const a = inAgentTurn('d1', never, () => first.work.then(() => { order.push('a') }))
    const b = inAgentTurn('d1', never, async () => { order.push('b') })
    await inAgentTurn('d2', never, async () => { order.push('other desktop') })
    expect(order).toEqual(['other desktop'])
    first.end()
    await Promise.all([a, b])
    expect(order).toEqual(['other desktop', 'a', 'b'])
  })

  it('a waiter that gives up leaves at once, never runs, and holds nobody up', async () => {
    const first = held()
    const a = inAgentTurn('d1', never, () => first.work)
    const left = new AbortController()
    const never2 = vi.fn(async () => {})
    const b = inAgentTurn('d1', left.signal, never2)
    const c = inAgentTurn('d1', never, async () => 'c')
    left.abort(new Error('left'))
    await expect(b).rejects.toThrow('left')
    first.end()
    await a
    expect(await c).toBe('c')
    expect(never2).not.toHaveBeenCalled()
  })

  it('a holder that gives up keeps the turn until its work has really ended', async () => {
    const first = held()
    const left = new AbortController()
    const a = inAgentTurn('d1', left.signal, () => first.work)
    const next = vi.fn(async () => {})
    const b = inAgentTurn('d1', never, next)
    await new Promise(r => setTimeout(r, 5))
    left.abort(new Error('left'))
    await expect(a).rejects.toThrow('left')
    await new Promise(r => setTimeout(r, 5))
    expect(next).not.toHaveBeenCalled()
    first.end()
    await b
    expect(next).toHaveBeenCalledTimes(1)
  })

  it('a holder that fails passes the turn on, and nothing is remembered afterwards', async () => {
    const first = held()
    const a = inAgentTurn('d1', never, () => first.work)
    const b = inAgentTurn('d1', never, async () => 'b')
    first.fail(new Error('agent gone'))
    await expect(a).rejects.toThrow('agent gone')
    expect(await b).toBe('b')
    await new Promise(r => setTimeout(r, 0))
    expect(_agentTurns()).toBe(0)
  })
})
