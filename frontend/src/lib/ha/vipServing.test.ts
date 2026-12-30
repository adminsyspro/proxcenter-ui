// roadmap#311, found at the lab: right after a key recovery the orchestrators
// restart (Docker backoff, up to a minute) and no node holds the VIP yet; a
// node address must not send the browser to an address nothing answers.
import { createServer, type Server } from 'node:net'

import { afterEach, describe, expect, it } from 'vitest'

import { createVipProbe } from './vipServing'

let server: Server | null = null
let accepted = 0

async function listen(): Promise<number> {
  accepted = 0
  server = createServer(socket => { accepted++; socket.destroy() })
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
  return (server!.address() as { port: number }).port
}

afterEach(async () => {
  await new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve()))
  server = null
})

describe('VIP probe', () => {
  it('answers true while something accepts connections on the VIP port', async () => {
    const port = await listen()
    expect(await createVipProbe({ host: '127.0.0.1', port })()).toBe(true)
  })

  it('answers false when nothing listens there', async () => {
    const port = await listen()
    await new Promise<void>(resolve => server!.close(() => resolve()))
    server = null
    expect(await createVipProbe({ host: '127.0.0.1', port })()).toBe(false)
  })

  it('answers false past its timeout on an address no host holds', async () => {
    // TEST-NET-1: never routed; unreachable or silent, both mean "not serving".
    const started = Date.now()
    expect(await createVipProbe({ host: '192.0.2.1', port: 443 }, { timeoutMs: 200 })()).toBe(false)
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('answers false without a VIP to probe', async () => {
    expect(await createVipProbe(null)()).toBe(false)
  })

  it('probes once per period, every caller sharing the answer', async () => {
    const port = await listen()
    let now = 1_000
    const probe = createVipProbe({ host: '127.0.0.1', port }, { ttlMs: 5_000, now: () => now })
    expect(await Promise.all([probe(), probe(), probe()])).toEqual([true, true, true])
    now += 4_000
    expect(await probe()).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(accepted).toBe(1)
    now += 2_000
    expect(await probe()).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(accepted).toBe(2)
  })

  it('sees the VIP come back at the next period', async () => {
    const port = await listen()
    await new Promise<void>(resolve => server!.close(() => resolve()))
    server = null
    let now = 1_000
    const probe = createVipProbe({ host: '127.0.0.1', port }, { ttlMs: 5_000, now: () => now })
    expect(await probe()).toBe(false)
    server = createServer(socket => socket.destroy())
    await new Promise<void>(resolve => server!.listen(port, '127.0.0.1', resolve))
    expect(await probe()).toBe(false)
    now += 6_000
    expect(await probe()).toBe(true)
  })
})
