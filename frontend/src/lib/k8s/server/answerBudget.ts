// What the clusters may make this process hold in memory.
//
// A cluster decides what it answers with: a few KiB on the wire can decode to
// GiB, and one page asks for some fifteen lists at once. So what is counted is
// not the size of one answer but what all of them are worth, per cluster and
// for the whole process, until a while after they were read.

import type { Duplex } from 'node:stream'
import { getHeapStatistics } from 'node:v8'
import { interceptors, type Dispatcher } from 'undici'
import { valueCounter } from './jsonValues'

const MIB = 1 << 20
/** A byte is held as received, as text and as a value. */
const BYTE_WEIGHT = 3
/** An object, a list or one more item: the client library builds an object of its own for each. */
const VALUE_WEIGHT = 80

export interface AnswerLimits {
  /** Bytes of one answer, decompressed. */
  answer: number
  /** What the answers of one cluster, then of all of them, may be worth. */
  cluster: number
  all: number
  /** An answer worth less is never refused: a health check goes through beside a heavy page. */
  free: number
  /** Once read and turned into objects, settleMs later, an answer counts for heldShare of its worth: its text is freed. */
  settleMs: number
  heldShare: number
  /** That share counts this long: a page takes 45 s at most, and most are done sooner. */
  holdMs: number
  deadlineMs: number
  /** The heap in use. What was read is refused for only when it is still there. */
  used: () => number
}

const heap = getHeapStatistics().heap_size_limit
const LIMITS: AnswerLimits = { answer: 64 * MIB, cluster: heap / 4, all: heap / 2, free: MIB, settleMs: 100, heldShare: 1 / 3, holdMs: 20_000, deadlineMs: 60_000, used: () => getHeapStatistics().used_heap_size }

/** `coming`: of the answers still being read, which the heap does not show yet. */
interface Share { all: number; coming: number }
/** The reads under way on a cluster, and those that wait for their turn. */
interface Gate { open: number; waiting: (() => void)[] }
interface Ledger extends Share { clusters: Map<string, Share>; warned: Map<string, number>; gates: Map<string, Gate> }
// On globalThis: each route bundle may have its own copy of this module.
const g = globalThis as { __pcK8sAnswers?: Ledger }
const ledger = (): Ledger => (g.__pcK8sAnswers ??= { all: 0, coming: 0, clusters: new Map(), warned: new Map(), gates: new Map() })

export function resetAnswerBudget(): void {
  g.__pcK8sAnswers = undefined
}

function count(l: Ledger, cluster: string, weight: number, coming: number): void {
  const share = l.clusters.get(cluster) ?? { all: 0, coming: 0 }
  for (const s of [l, share]) {
    s.all += weight
    s.coming += coming
  }
  if (share.all > 0) l.clusters.set(cluster, share)
  else l.clusters.delete(cluster)
}

/**
 * Whether one more piece is too much: the answers still coming go past the
 * limit on their own, or do with those read lately and the heap holds as much.
 * Most of what was read is dropped at once: the pages of a large cluster would
 * be refused for objects already freed.
 */
function tooMuch(l: Ledger, cluster: string, limits: AnswerLimits): boolean {
  const own = l.clusters.get(cluster) ?? { all: 0, coming: 0 }
  if (own.coming > limits.cluster || l.coming > limits.all) return true
  return (own.all > limits.cluster || l.all > limits.all) && limits.used() + l.coming > limits.all
}

const WARN_EVERY_MS = 60_000

/** The screens show the cluster as unreachable: the reason is for the log. */
function refuse(l: Ledger, cluster: string, reason: string): Error {
  const now = Date.now()
  for (const [c, at] of l.warned) if (now - at > WARN_EVERY_MS) l.warned.delete(c)
  if (!l.warned.has(cluster)) {
    l.warned.set(cluster, now)
    console.warn(`[k8s] answer of ${cluster} refused: ${reason}`)
  }
  return new Error(`Kubernetes answer refused: ${reason}`)
}

/** The host and port of an API server, as the transport dials them. */
export function clusterName(server: string): string {
  const u = new URL(server)
  return `${u.hostname.replace(/^\[|\]$/g, '')}:${u.port || 443}`
}

export interface Answer {
  /** Counts a piece of the answer, decompressed. Throws when it may not be kept. */
  add(chunk: Uint8Array): void
  /** The answer was read: it counts a while more. */
  read(): void
  /** The answer was not kept. */
  drop(): void
}

/** Counts one answer of a cluster, named by its host and port. */
export function openAnswer(cluster: string, limits: AnswerLimits = LIMITS): Answer {
  const l = ledger()
  let bytes = 0
  let weight = 0
  let closed = false
  const valuesOf = valueCounter()

  const drop = () => {
    if (closed) return
    closed = true
    count(l, cluster, -weight, -weight)
  }
  return {
    add(chunk) {
      if (closed) return
      const added = chunk.length * BYTE_WEIGHT + valuesOf(chunk) * VALUE_WEIGHT
      bytes += chunk.length
      weight += added
      count(l, cluster, added, added)
      if (bytes > limits.answer) {
        drop()
        throw refuse(l, cluster, `it is larger than ${limits.answer / MIB} MiB`)
      }
      if (weight > limits.free && tooMuch(l, cluster, limits)) {
        drop()
        throw refuse(l, cluster, 'too much was read from the clusters at once')
      }
    },
    read() {
      if (closed) return
      closed = true
      const held = Math.round(weight * limits.heldShare)
      setTimeout(() => count(l, cluster, held - weight, -weight), limits.settleMs).unref()
      setTimeout(() => count(l, cluster, -held, 0), limits.settleMs + limits.holdMs).unref()
    },
    drop,
  }
}

/** The reads of one cluster made at once: several people on the pages of a large one then wait a little, rather than be refused. */
const MAX_OPEN = 6
/** No read waits longer, nor makes others wait longer than SLOT_MS: a cluster that hangs does not hold its own pages back. */
const MAX_WAIT_MS = 1_000
const SLOT_MS = 5_000

/** Calls `go` when a read of the cluster may start, with what to call once it ended. */
function takeTurn(cluster: string, go: (leave: () => void) => void): void {
  const { gates } = ledger()
  const gate = gates.get(cluster) ?? { open: 0, waiting: [] }
  gates.set(cluster, gate)
  const start = () => {
    gate.open++
    let left = false
    const leave = () => {
      if (left) return
      left = true
      clearTimeout(slot)
      gate.open--
      if (gate.open < MAX_OPEN) gate.waiting[0]?.()
      if (!gate.open && gates.get(cluster) === gate) gates.delete(cluster)
    }
    const slot = setTimeout(leave, SLOT_MS)
    slot.unref()
    go(leave)
  }
  if (gate.open < MAX_OPEN) return start()
  const next = () => {
    clearTimeout(wait)
    gate.waiting.splice(gate.waiting.indexOf(next), 1)
    start()
  }
  const wait = setTimeout(next, MAX_WAIT_MS)
  gate.waiting.push(next)
}

type Headers = Record<string, string | string[] | undefined>

class CountedAnswer implements Dispatcher.DispatchHandler {
  private readonly answer: Answer
  private deadline: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly handler: Dispatcher.DispatchHandler, private readonly cluster: string, private readonly limits: AnswerLimits, private readonly leave: () => void) {
    this.answer = openAnswer(cluster, limits)
  }

  onRequestStart(controller: Dispatcher.DispatchController, context: unknown): void {
    this.handler.onRequestStart?.(controller, context)
  }

  onRequestUpgrade(controller: Dispatcher.DispatchController, status: number, headers: Headers, socket: Duplex): void {
    this.leave()
    this.handler.onRequestUpgrade?.(controller, status, headers, socket)
  }

  onResponseStart(controller: Dispatcher.DispatchController, status: number, headers: Headers, message?: string): void {
    clearTimeout(this.deadline)
    this.deadline = setTimeout(() => controller.abort(refuse(ledger(), this.cluster, 'it took too long')), this.limits.deadlineMs)
    this.deadline.unref()
    // What is still encoded here would be decoded, uncounted, further on.
    const encoding = String(headers['content-encoding'] ?? '').trim().toLowerCase()
    if (encoding && encoding !== 'identity') {
      controller.abort(refuse(ledger(), this.cluster, 'its encoding is not one ProxCenter reads'))
      return
    }
    this.handler.onResponseStart?.(controller, status, headers, message)
  }

  onResponseData(controller: Dispatcher.DispatchController, chunk: Buffer): void {
    this.answer.add(chunk)
    this.handler.onResponseData?.(controller, chunk)
  }

  onResponseEnd(controller: Dispatcher.DispatchController, trailers: Headers): void {
    clearTimeout(this.deadline)
    this.answer.read()
    this.leave()
    this.handler.onResponseEnd?.(controller, trailers)
  }

  onResponseError(controller: Dispatcher.DispatchController, error: Error): void {
    clearTimeout(this.deadline)
    this.answer.drop()
    this.leave()
    this.handler.onResponseError?.(controller, error)
  }
}

/** The dispatcher of a cluster, whose answers are decompressed and counted before anything keeps them. */
export function limitAnswers(dispatcher: Dispatcher, cluster: string, limits: AnswerLimits = LIMITS): Dispatcher {
  return dispatcher.compose(
    interceptors.decompress({ skipErrorResponses: false, maxSize: 2 * limits.answer }),
    dispatch => (opts, handler) => {
      if (opts.method !== 'GET') return dispatch(opts, new CountedAnswer(handler, cluster, limits, () => {}))
      takeTurn(cluster, leave => { dispatch(opts, new CountedAnswer(handler, cluster, limits, leave)) })
      return true
    },
  )
}
