/**
 * roadmap#285: the broker closes a session's console streams through the
 * registry ws-proxy leaves in the process; absent or failing, it says 0 and
 * logs the failure.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { closeVdiStreams } from './streams'

const KEY = Symbol.for('proxcenter.vdi.streams')
const g = globalThis as Record<symbol, unknown>
const before = g[KEY]

afterEach(() => {
  g[KEY] = before
  vi.restoreAllMocks()
})

describe('closeVdiStreams', () => {
  it('asks the ws-proxy registry of the process', () => {
    const close = vi.fn(() => 2)
    g[KEY] = { closeVdiStreams: close }
    expect(closeVdiStreams('vs-1', 'replaced')).toBe(2)
    expect(close).toHaveBeenCalledWith('vs-1', 'replaced')
  })

  it('answers 0 without ws-proxy in the process', () => {
    g[KEY] = undefined
    expect(closeVdiStreams('vs-1', 'disconnected')).toBe(0)
  })

  it('answers 0 and logs when the registry fails', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    g[KEY] = { closeVdiStreams: () => { throw new Error('boom') } }
    expect(closeVdiStreams('vs-1', 'replaced')).toBe(0)
    expect(log).toHaveBeenCalledWith('[vdi] streams of VDI session vs-1 not closed: boom')
  })
})
