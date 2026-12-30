// Whether something answers on the VIP of an HA install (roadmap#311).
//
// The VIP follows a node whose frontend, orchestrator and Patroni are healthy.
// Right after a key recovery the orchestrators restart (Docker backoff, up to
// a minute) and no node holds it: a node address must then serve the request
// itself rather than send the browser to an address nothing answers. A TCP
// connection is enough to tell, without TLS or credentials, and the answer is
// kept a few seconds so the proxy probes once per period, not per request.
import { connect } from 'node:net'

import { vipTarget } from './vipRedirect'

type Target = { host: string; port: number } | null
type Options = { timeoutMs?: number; ttlMs?: number; now?: () => number }

function answers(target: { host: string; port: number }, timeoutMs: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect({ host: target.host, port: target.port })
    const done = (up: boolean) => { socket.destroy(); resolve(up) }
    socket.setTimeout(timeoutMs, () => done(false))
    socket.once('connect', () => done(true))
    socket.once('error', () => done(false))
  })
}

export function createVipProbe(target: Target, { timeoutMs = 1_000, ttlMs = 5_000, now = Date.now }: Options = {}): () => Promise<boolean> {
  let checkedAt = -Infinity
  let last: Promise<boolean> = Promise.resolve(false)
  return () => {
    if (!target) return Promise.resolve(false)
    if (now() - checkedAt >= ttlMs) {
      checkedAt = now()
      last = answers(target, timeoutMs)
    }
    return last
  }
}

/** Whether the VIP answers, probed at most once every 5 seconds. */
export const vipServing = createVipProbe(vipTarget())
