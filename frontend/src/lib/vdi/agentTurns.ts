/**
 * Whose turn it is to talk to the guest agent of a desktop (roadmap#285): the
 * routes, and the reconciler for a server that is ready. In a module of its own,
 * since the reconciler cannot import desktopVm.ts, which reads its inventory.
 */
import { unlessAborted } from './infrastructure'

// On globalThis: Next dev may give two routes their own copy of this module.
const KEY = Symbol.for('proxcenter.vdiAgentTurns')
const g = globalThis as unknown as Record<symbol, Map<string, Promise<unknown>> | undefined>
const turns = g[KEY] ?? (g[KEY] = new Map<string, Promise<unknown>>())

/** For tests. */
export function _agentTurns(): number {
  return turns.size
}

/**
 * Runs `work` once every earlier one on the same desktop is over: two commands
 * at once in one guest agent lose answers. The wait ends, by a rejection, as
 * soon as `signal` fires, and `work` is then never started.
 * In this process only: with two ProxCenter the lock taken in Windows by the
 * scripts, and the conditional updates of the row, keep them apart.
 */
export async function inAgentTurn<T>(desktopId: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  const before = turns.get(desktopId) ?? Promise.resolve()
  const mine = before.then(() => {
    signal.throwIfAborted()
    return work()
  })
  const over = mine.catch(() => {})
  turns.set(desktopId, over)
  void over.then(() => { if (turns.get(desktopId) === over) turns.delete(desktopId) })
  return unlessAborted(mine, signal)
}
