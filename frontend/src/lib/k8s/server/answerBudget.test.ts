// @vitest-environment node
import { describe, it, expect, afterAll, afterEach, beforeEach, vi } from 'vitest'
import * as http from 'node:http'
import * as zlib from 'node:zlib'
import type { AddressInfo } from 'node:net'
import { Agent, fetch } from 'undici'
import { limitAnswers, openAnswer, resetAnswerBudget, type AnswerLimits } from './answerBudget'

const MIB = 1 << 20
// Held well past the time a busy machine takes for the reads of a test.
const LIMITS: AnswerLimits = { answer: 4 * MIB, cluster: 32 * MIB, all: 48 * MIB, free: 64 << 10, settleMs: 0, heldShare: 1, holdMs: 30_000, deadlineMs: 5_000, used: () => Infinity }

type Reply = (res: http.ServerResponse, req: http.IncomingMessage) => void
let reply: Reply
const server = http.createServer((req, res) => reply(res, req))
const agent = new Agent()
let url = ''

beforeEach(async () => {
  resetAnswerBudget()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  if (!server.listening) await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
})
afterEach(() => vi.restoreAllMocks())
afterAll(async () => { await agent.close(); server.close() })

const json = (body: string, encoding?: string, status = 200): Reply => res => {
  const packed = encoding === 'gzip' ? zlib.gzipSync(body) : encoding === 'br' ? zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 1 } }) : Buffer.from(body)
  res.writeHead(status, { 'content-type': 'application/json', ...(encoding ? { 'content-encoding': encoding } : {}) })
  res.end(packed)
}
const read = async (cluster = 'a:6443', limits = LIMITS): Promise<string> => {
  const res = await fetch(url, { dispatcher: limitAnswers(agent, cluster, limits) })
  return res.text()
}
const refusal = async (p: Promise<unknown>): Promise<string> => {
  try { await p } catch (e) { return String(((e as Error).cause as Error | undefined)?.message ?? (e as Error).message) }
  return 'read'
}
/** Text worth `mib` MiB of budget. */
const worth = (mib: number) => JSON.stringify({ x: 'a'.repeat(Math.floor((mib * MIB) / 3)) })

describe('limitAnswers', () => {
  it.each([undefined, 'gzip', 'br'])('gives an ordinary answer as it is (%s)', async encoding => {
    const body = JSON.stringify({ items: Array.from({ length: 500 }, (_, i) => ({ metadata: { name: `pod-é-${i}`, labels: { app: 'web, "front"' } } })) })
    reply = json(body, encoding)
    expect(await read()).toBe(body)
  })

  it.each([undefined, 'gzip', 'br'])('ends an answer larger than the limit once decoded (%s)', async encoding => {
    reply = json(JSON.stringify({ x: 'a'.repeat(5 * MIB) }), encoding)
    expect(await refusal(read())).toMatch(/larger than 4 MiB/)
  })

  it('an error answer is bounded too', async () => {
    reply = json(JSON.stringify({ message: 'a'.repeat(5 * MIB) }), 'gzip', 500)
    expect(await refusal(read())).toMatch(/larger than 4 MiB/)
  })

  it('refuses an encoding it cannot count', async () => {
    reply = res => { res.writeHead(200, { 'content-encoding': 'compress' }); res.end('{}') }
    expect(await refusal(read())).toMatch(/encoding/)
  })

  it('counts the values, that take far more than their text', async () => {
    reply = json(`{"items":[${'{},'.repeat(300_000)}{}]}`, 'gzip')
    expect(await refusal(read())).toMatch(/too much/)
  })

  it('does not count what a string holds', async () => {
    const body = JSON.stringify({ x: '{},[\\"'.repeat(150_000) })
    reply = json(body)
    expect(await read()).toBe(body)
  })

  it('adds up the answers of a cluster', async () => {
    reply = json(worth(10))
    await read(); await read(); await read()
    expect(await refusal(read())).toMatch(/too much/)
  })

  it('forgets an answer a while after it was read', async () => {
    const limits = { ...LIMITS, answer: 32 * MIB, holdMs: 100 }
    const weighty = Buffer.from(worth(25))
    const first = openAnswer('a:6443', limits)
    first.add(weighty)
    first.read()
    expect(() => openAnswer('a:6443', limits).add(weighty)).toThrow(/too much/)
    await new Promise(r => setTimeout(r, limits.holdMs + 200))
    expect(() => openAnswer('a:6443', limits).add(weighty)).not.toThrow()
  })

  it('an answer counts in full while it is read, then for a share of it', async () => {
    const limits = { ...LIMITS, heldShare: 1 / 3 }
    reply = json(worth(10))
    // 10, then 3.3 each: the seventh would pass 32 with nine of them held.
    for (let i = 0; i < 6; i++) { await read('a:6443', limits); await new Promise(r => setTimeout(r, 10)) }
    expect(await refusal(Promise.all([read('a:6443', limits), read('a:6443', limits), read('a:6443', limits)]))).toMatch(/too much/)
  })

  it('leaves the other clusters their share, within that of all', async () => {
    reply = json(worth(10))
    await read('a:6443'); await read('a:6443'); await read('a:6443')
    expect(await refusal(read('b:6443'))).toBe('read')
    expect(await refusal(read('c:6443'))).toMatch(/too much/)
  })

  it('a small answer goes through whatever the others took', async () => {
    reply = json(worth(10))
    await read(); await read(); await read()
    reply = json('{"items":[]}')
    expect(await refusal(read())).toBe('read')
  })

  it('a refused answer holds nothing', async () => {
    reply = json(worth(11.9))
    await read(); await read()
    expect(await refusal(read())).toMatch(/too much/)
    reply = json(worth(7))
    expect(await refusal(read())).toBe('read')
  })

  it('ends an answer that does not finish', async () => {
    reply = res => { res.writeHead(200); res.write('{'); const t = setInterval(() => res.write(' '), 20); res.on('close', () => clearInterval(t)) }
    expect(await refusal(read('a:6443', { ...LIMITS, deadlineMs: 150 }))).toMatch(/took too long/)
  })

  it('says in the log which cluster was refused, without repeating it', async () => {
    reply = json(JSON.stringify({ x: 'a'.repeat(5 * MIB) }))
    await refusal(read()); await refusal(read())
    expect(console.warn).toHaveBeenCalledTimes(1)
    expect(vi.mocked(console.warn).mock.calls[0].join(' ')).toContain('a:6443')
  })
})

describe('openAnswer', () => {
  it('shares the budget of the cluster', async () => {
    reply = json(worth(10))
    await read(); await read(); await read()
    const answer = openAnswer('a:6443', LIMITS)
    expect(() => answer.add(Buffer.from(worth(10)))).toThrow(/too much/)
  })
})

describe('what was read and dropped', () => {
  const limits = (used: number): AnswerLimits => ({ ...LIMITS, answer: 32 * MIB, holdMs: 60_000, used: () => used })
  it('does not refuse the next answers while the heap stays low', async () => {
    reply = json(worth(20))
    for (let i = 0; i < 6; i++) {
      expect(await refusal(read('a:6443', limits(10 * MIB)))).toBe('read')
      await new Promise(r => setTimeout(r, 20))
    }
    expect(await refusal(read('a:6443', limits(40 * MIB)))).toMatch(/too much was read/)
  })
  it('the answers still coming are refused past the limit, however low the heap', async () => {
    const open = [1, 2].map(() => openAnswer('a:6443', limits(0)))
    open[0].add(Buffer.from(worth(20)))
    expect(() => open[1].add(Buffer.from(worth(20)))).toThrow(/too much was read/)
    open[0].drop()
    expect(() => openAnswer('a:6443', limits(0)).add(Buffer.from(worth(20)))).not.toThrow()
  })
})

describe('many reads at once', () => {
  const held: http.ServerResponse[] = []
  const reached = async (n: number) => { while (held.length < n) await new Promise(r => setTimeout(r, 5)) }
  beforeEach(() => { held.length = 0; reply = res => { held.push(res) } })

  it('of one cluster take their turn, and another cluster does not wait', async () => {
    const reads = Array.from({ length: 8 }, () => read())
    await reached(6)
    const other = read('b:6443')
    await reached(7)
    await new Promise(r => setTimeout(r, 100))
    expect(held).toHaveLength(7)
    for (const res of held.slice(0, 2)) res.end('{}')
    await reached(9)
    for (const res of held.slice(2)) res.end('{}')
    expect(await Promise.all([...reads, other])).toEqual(Array(9).fill('{}'))
  })
  it('of a cluster that hangs wait a second at most', async () => {
    const start = Date.now()
    const reads = Array.from({ length: 8 }, () => read())
    await reached(8)
    expect(Date.now() - start).toBeGreaterThan(900)
    expect(Date.now() - start).toBeLessThan(2_500)
    for (const res of held) res.end('{}')
    await Promise.all(reads)
  })
  it('a read given up while it waits takes no turn for good', async () => {
    const reads = Array.from({ length: 6 }, () => read())
    await reached(6)
    const gone = new AbortController()
    const left = fetch(url, { dispatcher: limitAnswers(agent, 'a:6443', LIMITS), signal: gone.signal }).then(() => 'read', () => 'aborted')
    const last = read()
    gone.abort()
    expect(await left).toBe('aborted')
    held[0].end('{}')
    await reached(7)
    for (const res of held.slice(1)) res.end('{}')
    expect(await Promise.all([...reads, last])).toEqual(Array(7).fill('{}'))
  })
})
