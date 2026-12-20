import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const executeSSH = vi.fn()
const resolveNodeSshEndpoint = vi.fn()

vi.mock('@/lib/ssh/exec', () => ({ executeSSH: (...a: unknown[]) => executeSSH(...a) }))
vi.mock('@/lib/ssh/node-endpoint', () => ({ resolveNodeSshEndpoint: (...a: unknown[]) => resolveNodeSshEndpoint(...a) }))

import { clearNodePowerCache, readNodesPower } from './nodePower'
import { RAPL_COMMAND } from './rapl'

const Z = '/sys/class/powercap'
const MEASURED = [
  '/proc/uptime:100.00 1.00', `${Z}/intel-rapl:0/name:package-0`, `${Z}/intel-rapl:0/energy_uj:0`,
  '/proc/uptime:101.00 1.00', `${Z}/intel-rapl:0/name:package-0`, `${Z}/intel-rapl:0/energy_uj:80000000`,
].join('\n')
const NO_ZONE = '/proc/uptime:100.00 1.00\n/proc/uptime:101.00 1.00'
const NO_ACCESS = `/proc/uptime:100.00 1.00\n${Z}/intel-rapl:0/name:package-0\n/proc/uptime:101.00 1.00\n${Z}/intel-rapl:0/name:package-0`

const CONN = { id: 'c1' }

beforeEach(() => {
  clearNodePowerCache()
  executeSSH.mockReset()
  resolveNodeSshEndpoint.mockReset()
  resolveNodeSshEndpoint.mockImplementation(async (_c: unknown, node: string) => ({ host: `${node}.lab`, port: 22 }))
})

afterEach(() => {
  vi.useRealTimers()
})

describe('readNodesPower', () => {
  it('runs the RAPL read as a read-only catalog operation on each node', async () => {
    executeSSH.mockResolvedValue({ success: true, output: MEASURED })

    const out = await readNodesPower(CONN, ['pve1'])

    expect(out.get('pve1')).toEqual({ available: true, packageW: 80, dramW: 0, watts: 80 })
    expect(executeSSH).toHaveBeenCalledWith('c1', { host: 'pve1.lab', port: 22 }, RAPL_COMMAND, 8_000, { op: 'node.power', readOnly: true, asAccount: true })
  })

  it('reports why a node has no measurement', async () => {
    executeSSH.mockImplementation(async (_c: string, target: { host: string }) => {
      if (target.host === 'vm.lab') return { success: true, output: NO_ZONE }
      if (target.host === 'locked.lab') return { success: true, output: NO_ACCESS }

      return { success: false, error: 'SSH not enabled for this connection' }
    })

    const out = await readNodesPower(CONN, ['vm', 'locked', 'down'])

    expect(out.get('vm')).toEqual({ available: false, reason: 'no-rapl' })
    expect(out.get('locked')).toEqual({ available: false, reason: 'no-access' })
    expect(out.get('down')).toEqual({ available: false, reason: 'ssh-unavailable' })
  })

  it('turns a thrown error into ssh-unavailable, never into a rejection', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    resolveNodeSshEndpoint.mockRejectedValue(new Error('no address\nfor node'))

    await expect(readNodesPower(CONN, ['pve1'])).resolves.toEqual(new Map([['pve1', { available: false, reason: 'ssh-unavailable' }]]))
    expect(warn).toHaveBeenCalledWith('[green] node power read failed:', 'no address for node')
    warn.mockRestore()
  })

  it('serves a reading from the cache for a minute, then reads again', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-20T08:00:00Z'))
    executeSSH.mockResolvedValue({ success: true, output: MEASURED })

    await readNodesPower(CONN, ['pve1'])
    vi.setSystemTime(new Date('2026-12-20T08:00:59Z'))
    await readNodesPower(CONN, ['pve1'])
    expect(executeSSH).toHaveBeenCalledTimes(1)

    vi.setSystemTime(new Date('2026-12-20T08:01:01Z'))
    await readNodesPower(CONN, ['pve1'])
    expect(executeSSH).toHaveBeenCalledTimes(2)
  })

  it('asks a node without RAPL again only after an hour, an unreachable one after five minutes', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-20T08:00:00Z'))
    executeSSH.mockImplementation(async (_c: string, target: { host: string }) =>
      target.host === 'vm.lab' ? { success: true, output: NO_ZONE } : { success: false })

    await readNodesPower(CONN, ['vm', 'down'])
    vi.setSystemTime(new Date('2026-12-20T08:10:00Z'))
    await readNodesPower(CONN, ['vm', 'down'])
    // Ten minutes later: only the unreachable node was asked again.
    expect(executeSSH.mock.calls.map(c => c[1].host)).toEqual(['vm.lab', 'down.lab', 'down.lab'])

    vi.setSystemTime(new Date('2026-12-20T09:00:01Z'))
    await readNodesPower(CONN, ['vm'])
    expect(executeSSH).toHaveBeenCalledTimes(4)
  })

  it('keys the cache by connection', async () => {
    executeSSH.mockResolvedValue({ success: true, output: MEASURED })

    await readNodesPower({ id: 'c1' }, ['pve1'])
    await readNodesPower({ id: 'c2' }, ['pve1'])

    expect(executeSSH).toHaveBeenCalledTimes(2)
  })

  it('keeps at most six sessions open at once', async () => {
    let open = 0
    let peak = 0

    executeSSH.mockImplementation(async () => {
      open++
      peak = Math.max(peak, open)
      await new Promise(r => setTimeout(r, 5))
      open--

      return { success: true, output: MEASURED }
    })

    const nodes = Array.from({ length: 15 }, (_, i) => `n${i}`)
    const out = await readNodesPower(CONN, nodes)

    expect(out.size).toBe(15)
    expect(peak).toBe(6)
  })

  it('opens no session for an empty node list', async () => {
    expect((await readNodesPower(CONN, [])).size).toBe(0)
    expect(executeSSH).not.toHaveBeenCalled()
  })
})
