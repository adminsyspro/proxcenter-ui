/**
 * Close the console streams of a VDI session (roadmap#285, one console per
 * desktop): every socket of it, browser and PVE side, with code 4409 (replaced,
 * disconnected) or 4410 (logged_off, a Windows sign-out).
 *
 * ws-proxy runs in the same process as Next (start.js) and leaves its tracker
 * in a global registry. A stream held by another replica, or a ws-proxy run
 * on its own (dev), is closed at its next heartbeat instead, which lists the
 * session as ended (60 s at most). Returns how many sockets were closed here.
 */
import { logVdiFailure } from './log'

export type VdiStreamCloseReason = 'replaced' | 'disconnected' | 'logged_off'

type Registry = { closeVdiStreams: (vdiSessionId: string, reason: string) => number }

const KEY = Symbol.for('proxcenter.vdi.streams')

export function closeVdiStreams(vdiSessionId: string, reason: VdiStreamCloseReason): number {
  const registry = (globalThis as Record<symbol, Registry | undefined>)[KEY]
  if (!registry) return 0
  try {
    return registry.closeVdiStreams(vdiSessionId, reason)
  } catch (e) {
    logVdiFailure(`streams of VDI session ${vdiSessionId} not closed`, e)
    return 0
  }
}
