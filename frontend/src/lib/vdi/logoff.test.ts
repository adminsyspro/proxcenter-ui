import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ exec: vi.fn<(...a: any[]) => Promise<any>>() }))
vi.mock('@/lib/guestFileRestore/writers/agent', async () => ({ agentExec: (await import('./__tests__/fakeAgent')).repeatsAsk(m.exec) }))

const { LOGOFF_COMMAND, LOGOFF_SCRIPT, LogoffAgentUnavailable, logoffLinuxSession, logoffWindowsSessions } = await import('./logoff')
const { LINUX_LOGOFF_COMMAND } = await import('./linuxScripts')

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

describe('logoffLinuxSession', () => {
  const signal = new AbortController().signal
  const answers = (value: object) => ({ exitcode: 0, out: `${JSON.stringify(value)}\n`, err: '', truncated: false })
  const BUSY = answers({ ok: false, detail: 'lock: busy 0x00000001' })
  const LATE = answers({ ok: false, detail: 'session: TimeoutExpired 0x00000000' })

  it('runs its one script, without any input, and resolves to 1 or 0', async () => {
    for (const closed of [1, 0]) {
      m.exec.mockResolvedValue(answers({ ok: true, closed, programs: true }))
      expect(await logoffLinuxSession(target, signal)).toBe(closed)
    }
    expect(m.exec.mock.calls[0].slice(1, 3)).toEqual([LINUX_LOGOFF_COMMAND, undefined])
    expect(m.exec.mock.calls[0][4]).toBe(30_000)
  })

  it('says in the log that what the user left running was not ended, and succeeds', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    m.exec.mockResolvedValue(answers({ ok: true, closed: 1, programs: false }))
    expect(await logoffLinuxSession(target, signal)).toBe(1)
    expect(log.mock.calls.flat()).toEqual([expect.stringMatching(/VMID 28601.*still run/)])
    log.mockClear()
    m.exec.mockResolvedValue(answers({ ok: true, closed: 1, programs: true }))
    await logoffLinuxSession(target, signal)
    expect(log).not.toHaveBeenCalled()
    log.mockRestore()
  })

  it('waits for an opening under way, or a slow desktop, until its time runs out', async () => {
    m.exec.mockResolvedValueOnce(BUSY).mockResolvedValueOnce(LATE).mockResolvedValueOnce(answers({ ok: true, closed: 1, programs: true }))
    expect(await logoffLinuxSession(target, signal)).toBe(1)
    const time = new AbortController()
    m.exec.mockImplementation(async () => { time.abort(); return BUSY })
    expect(await logoffLinuxSession(target, time.signal).catch(x => x)).toBeInstanceOf(LogoffAgentUnavailable)
  })

  it.each(['QEMU guest agent is not running', 'Guest command timed out after 30 s', 'No QEMU guest agent configured', 'connect ECONNREFUSED 10.0.0.1:8006'])('rejects LogoffAgentUnavailable: %s', async text => {
    m.exec.mockRejectedValue(new Error(text))
    expect(await logoffLinuxSession(target, signal).catch(x => x)).toBeInstanceOf(LogoffAgentUnavailable)
  })

  it('rejects a plain Error when the script or Proxmox fails, with a step and a code at most', async () => {
    for (const [value, said] of [[{ ok: false, detail: 'session: exit 0x00000005' }, 'session: exit 0x00000005'], [{ ok: false, detail: 'mallory' }, 'script_failed'], [{ ok: true, closed: 7 }, 'unexpected output']] as const) {
      m.exec.mockResolvedValue(answers(value))
      const e = await logoffLinuxSession(target, signal).catch(x => x)
      expect(e).not.toBeInstanceOf(LogoffAgentUnavailable)
      expect(e.message).toContain(said)
      expect(e.message).not.toContain('mallory')
    }
    m.exec.mockRejectedValue(new Error('PVE 403 permission denied'))
    expect(await logoffLinuxSession(target, signal).catch(x => x)).not.toBeInstanceOf(LogoffAgentUnavailable)
  })
})
