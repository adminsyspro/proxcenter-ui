/**
 * roadmap#285: how a script is run through the guest agent (guestAgent.ts). The agent knows
 * a command by the number of its process, which the system gives again: it may hand over
 * the answer of an earlier one that nobody waited for.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ exec: vi.fn<(...a: any[]) => Promise<any>>() }))
vi.mock('@/lib/guestFileRestore/writers/agent', () => ({ agentExec: m.exec }))

import { act, AGENT_SILENT, run } from './guestAgent'

const target = { conn: { id: 'c1' }, node: 'pve1', vmid: 28641 } as any
const signal = new AbortController().signal
const COMMAND = ['script']
/** What the agent hands over: `answer` of the number it was asked. */
const hands = (answer: (ask: string) => object) => m.exec.mockImplementation(async (_t, _c, input) => ({ exitcode: 0, out: JSON.stringify(answer(JSON.parse(input).ask)), err: '', truncated: false }))
const asked = () => m.exec.mock.calls.map(c => JSON.parse(c[2]))

beforeEach(() => { m.exec.mockReset() })

describe('run', () => {
  it('gives each question a number of its own beside its input, and takes the answer that repeats it', async () => {
    hands(ask => ({ ok: true, occupied: true, ask }))
    for (const input of [undefined, { id: 2 }]) expect(await run(target, COMMAND, signal, 1_000, input)).toEqual({ kind: 'answer', value: { ok: true, occupied: true } })
    const [a, b] = asked()
    expect(a).toEqual({ ask: expect.stringMatching(/^[0-9a-f-]{36}$/) })
    expect(b).toEqual({ id: 2, ask: expect.any(String) })
    expect(a.ask).not.toBe(b.ask)
  })

  it.each([
    ['of an earlier question', () => ({ ok: true, signedIn: false, ask: 'an-older-one' })],
    ['of an earlier question that failed', () => ({ ok: false, detail: 'sessions: Error 0x80070005', ask: 'an-older-one' })],
    ['without a number', () => ({ ok: true, signedIn: false })],
  ])('knows nothing from an answer %s, as if ours was lost', async (_what, answer) => {
    hands(answer)
    expect(await run(target, COMMAND, signal, 1_000)).toEqual({ kind: 'silent' })
    expect(await act(target, COMMAND, { id: 2 }, undefined, signal)).toEqual({ ok: false, detail: AGENT_SILENT })
  })

  it('tells the failure of a script that could not even read its number', async () => {
    hands(() => ({ ok: false, detail: 'start: PathNotFound 0x80070002' }))
    expect(await run(target, COMMAND, signal, 1_000)).toEqual({ kind: 'failed', detail: 'start: PathNotFound 0x80070002' })
  })
})
