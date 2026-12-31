/**
 * roadmap#285: who is on a desktop, as its system says it, and the sign-out of a session
 * that nobody has on screen (guestSession.ts). The scripts of Linux run for real in
 * linuxSession.test.ts; those of Windows can only be read here.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ exec: vi.fn<(...a: any[]) => Promise<any>>() }))
vi.mock('@/lib/guestFileRestore/writers/agent', async io => ({ ...(await io<typeof import('@/lib/guestFileRestore/writers/agent')>()), agentExec: (await import('./__tests__/fakeAgent')).repeatsAsk(m.exec) }))

import { lookAtSession, signOutCut } from './guestSession'
import { LINUX_SESSION_COMMAND, LINUX_SIGN_OUT_CUT_COMMAND } from './linuxScripts'
import { LogoffAgentUnavailable } from './logoff'
import { DESKTOP_SESSION_COMMAND, DESKTOP_SESSION_SCRIPT, SIGN_OUT_CUT_COMMAND, SIGN_OUT_CUT_SCRIPT } from './windowsScripts'

const target = { conn: { id: 'c1' }, node: 'pve1', vmid: 28641 } as any
const signal = new AbortController().signal
const prints = (o: unknown) => m.exec.mockResolvedValue({ exitcode: 0, out: JSON.stringify(o), err: '', truncated: false })
const breaks = (text: string) => m.exec.mockRejectedValue(new Error(text))
const SILENT = 'PVE 500 /x: {"message":"QEMU guest agent is not running\\n"}'

beforeEach(() => { m.exec.mockReset() })

describe.each([['Windows', false, DESKTOP_SESSION_COMMAND, SIGN_OUT_CUT_COMMAND], ['Linux', true, LINUX_SESSION_COMMAND, LINUX_SIGN_OUT_CUT_COMMAND]])('on %s', (_name, linux, look, signOut) => {
  it('reads who is there, and takes nothing else for an answer', async () => {
    const seen = { signedIn: true, connected: false, upForMs: 1_000 }
    prints({ ok: true, ...seen })
    expect(await lookAtSession(target, linux, signal)).toEqual(seen)
    expect(m.exec.mock.calls[0][1]).toEqual([...look])
    for (const over of [{ signedIn: 1 }, { connected: undefined }, { upForMs: '9' }]) {
      prints({ ok: true, ...seen, ...over })
      expect(await lookAtSession(target, linux, signal)).toEqual({ silent: true, detail: 'unreadable_answer' })
    }
    prints({ ok: false, detail: 'sessions: COMException 0x800706ba' })
    expect(await lookAtSession(target, linux, signal)).toEqual({ silent: true, detail: 'sessions: COMException 0x800706ba' })
    breaks(SILENT)
    expect(await lookAtSession(target, linux, signal)).toEqual({ silent: true })
  })

  it('signs out, says when somebody has it on screen, and tells silence from a failure', async () => {
    prints({ ok: true, connected: false, closed: 1, programs: true })
    expect(await signOutCut(target, linux, signal)).toBe(true)
    expect(m.exec.mock.calls[0][1]).toEqual([...signOut])
    prints({ ok: true, connected: true, closed: 0, programs: true })
    expect(await signOutCut(target, linux, signal)).toBe(false)
    prints({ ok: true, closed: 1, programs: true })
    await expect(signOutCut(target, linux, signal)).rejects.toThrow('unexpected output')
    prints({ ok: false, detail: 'sessions: COMException 0x80070005' })
    await expect(signOutCut(target, linux, signal)).rejects.toThrow('0x80070005')
    breaks(SILENT)
    await expect(signOutCut(target, linux, signal)).rejects.toThrow(LogoffAgentUnavailable)
  })
})

describe('the scripts of Windows', () => {
  it('look at every session but the one of the services, and only then sign out', () => {
    for (const script of [DESKTOP_SESSION_SCRIPT, SIGN_OUT_CUT_SCRIPT]) {
      expect(script).toContain('if (s.Id == 0 || String.IsNullOrEmpty(Text(s.Id, UserName))) continue;')
      expect(script).toContain('const int Disconnected = 4;')
      expect(script).toMatch(/^[\x0a\x20-\x7e]+$/)
    }
    expect(DESKTOP_SESSION_SCRIPT).not.toContain('WTSLogoffSession')
    // The list is read whole before the first is signed out.
    const [reads, acts] = [SIGN_OUT_CUT_SCRIPT.indexOf('return -1;'), SIGN_OUT_CUT_SCRIPT.indexOf('if (WTSLogoffSession(')]
    expect(reads).toBeGreaterThan(0)
    expect(acts).toBeGreaterThan(SIGN_OUT_CUT_SCRIPT.indexOf('} finally { WTSFreeMemory(list); }', reads))
  })
})
