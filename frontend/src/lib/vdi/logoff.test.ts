import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ exec: vi.fn<(...a: any[]) => Promise<any>>() }))
vi.mock('@/lib/guestFileRestore/writers/agent', () => ({ agentExec: m.exec }))

const { LOGOFF_COMMAND, LOGOFF_SCRIPT, LogoffAgentUnavailable, logoffWindowsSessions } = await import('./logoff')

const target = { conn: {} as any, node: 'pve1', vmid: 28601 }

beforeEach(() => { m.exec.mockReset() })

describe('logoff command', () => {
  it('is the encoded script, the same on every call', async () => {
    expect(LOGOFF_COMMAND.slice(0, 4)).toEqual(['powershell.exe', '-NoProfile', '-NonInteractive', '-EncodedCommand'])
    expect(Buffer.from(LOGOFF_COMMAND[4], 'base64').toString('utf16le')).toBe(LOGOFF_SCRIPT)
    m.exec.mockResolvedValue({ exitcode: 0, out: '1\r\n', err: '', truncated: false })
    await logoffWindowsSessions(target)
    await logoffWindowsSessions(target)
    expect(m.exec.mock.calls[0][1]).toEqual([...LOGOFF_COMMAND])
    expect(m.exec.mock.calls[1][1]).toEqual(m.exec.mock.calls[0][1])
    expect(m.exec.mock.calls[0][4]).toBe(30_000)
  })
})

describe('logoffWindowsSessions', () => {
  it('resolves to the count the script prints', async () => {
    m.exec.mockResolvedValue({ exitcode: 0, out: '1\r\n', err: '', truncated: false })
    expect(await logoffWindowsSessions(target)).toBe(1)
    m.exec.mockResolvedValue({ exitcode: 0, out: '0\r\n', err: '', truncated: false })
    expect(await logoffWindowsSessions(target)).toBe(0)
  })

  it('rejects LogoffAgentUnavailable when the agent is not running', async () => {
    m.exec.mockRejectedValue(new Error('QEMU guest agent is not running'))
    const e = await logoffWindowsSessions(target).catch(x => x)
    expect(e instanceof LogoffAgentUnavailable).toBe(true)
  })

  it('rejects LogoffAgentUnavailable on the exec timeout agentExec throws', async () => {
    m.exec.mockRejectedValue(new Error('Guest command timed out after 30 s'))
    expect(await logoffWindowsSessions(target).catch(x => x)).toBeInstanceOf(LogoffAgentUnavailable)
  })

  it('rejects LogoffAgentUnavailable when no QEMU guest agent is configured', async () => {
    m.exec.mockRejectedValue(new Error('No QEMU guest agent configured'))
    expect(await logoffWindowsSessions(target).catch(x => x)).toBeInstanceOf(LogoffAgentUnavailable)
  })

  it('rejects a plain Error when the script exits 0 with an unparsable output', async () => {
    m.exec.mockResolvedValue({ exitcode: 0, out: 'abc', err: '', truncated: false })
    const e = await logoffWindowsSessions(target).catch(x => x)
    expect(e).toBeInstanceOf(Error)
    expect(e).not.toBeInstanceOf(LogoffAgentUnavailable)
  })

  it('rejects a plain Error, with stderr, when the script fails', async () => {
    m.exec.mockResolvedValue({ exitcode: 1, out: '', err: 'boom', truncated: false })
    const e = await logoffWindowsSessions(target).catch(x => x)
    expect(e).toBeInstanceOf(Error)
    expect(e).not.toBeInstanceOf(LogoffAgentUnavailable)
    expect(e.message).toContain('boom')
  })
})
