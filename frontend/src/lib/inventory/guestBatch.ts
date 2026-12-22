// A batch over a set of guests, one request per guest: the scheduling, the
// follow-up and the counts shared by the bulk power actions and the bulk tags.
// Each guest goes through its own single-guest route, so the RBAC, vDC scope
// and audit are those of an action on that guest alone.

export interface BatchGuest {
  connId: string
  node: string
  type: string
  vmid: string | number
}

/**
 * Where a guest of the batch stands. `timeout`: the order was taken but the
 * task still runs after the follow-up budget; `cancelled`: never sent, the
 * operator stopped the batch first.
 */
export type BulkGuestStatus = 'queued' | 'running' | 'completed' | 'failed' | 'timeout' | 'cancelled'

export interface BulkGuestResult {
  status: BulkGuestStatus
  error?: string
  /** A task done with `WARNINGS: n`: what Proxmox warned about. */
  warning?: string
}

export interface GuestBatchOutcome {
  success: number
  errors: number
  /** Orders taken whose task still ran when the follow-up gave up. */
  stillRunning?: number
  /** Guests never sent because the batch was stopped. */
  cancelled?: number
  /** First refusal message, shown next to the counts. */
  firstError?: string
  /** One result per guest, in the order given. */
  results?: BulkGuestResult[]
}

export interface GuestBatchOptions {
  /** Guests in flight per host. */
  perNode: number
  /** Guests in flight over the batch. */
  total: number
  /** Every change of a guest's status, by its index in `guests`. */
  onUpdate?: (index: number, result: BulkGuestResult) => void
  /** Checked before each send: false stops the batch, the guests not sent yet are cancelled. */
  shouldContinue?: () => boolean
}

function summarize(results: BulkGuestResult[]): GuestBatchOutcome {
  const count = (status: BulkGuestStatus) => results.filter(r => r.status === status).length
  const firstError = results.find(r => r.status === 'failed')?.error
  const stillRunning = count('timeout')
  const cancelled = count('cancelled')

  return {
    success: count('completed'),
    errors: count('failed'),
    ...(stillRunning ? { stillRunning } : {}),
    ...(cancelled ? { cancelled } : {}),
    ...(firstError ? { firstError } : {}),
    results,
  }
}

export function runGuestBatch<G extends BatchGuest>(
  guests: ReadonlyArray<G>,
  runOne: (guest: G) => Promise<BulkGuestResult>,
  options: GuestBatchOptions,
): Promise<GuestBatchOutcome> {
  const { perNode, total } = options
  const results: BulkGuestResult[] = guests.map(() => ({ status: 'queued' }))
  const queue = guests.map((_, i) => i)
  const busy = new Map<string, number>()
  let running = 0
  let left = guests.length

  const set = (index: number, result: BulkGuestResult) => {
    results[index] = result
    options.onUpdate?.(index, result)
  }
  const hostOf = (index: number) => `${guests[index].connId}\u0000${guests[index].node}`

  return new Promise(resolve => {
    if (left === 0) {
      resolve(summarize(results))

      return
    }

    const settle = () => {
      if (left === 0) resolve(summarize(results))
    }

    // Fills the free slots, in the order given, skipping a guest whose host
    // is full for one of the next hosts. Called again as each guest ends.
    const pump = () => {
      if (options.shouldContinue?.() === false && queue.length > 0) {
        for (const index of queue.splice(0)) set(index, { status: 'cancelled' })
        left = running
        settle()

        return
      }

      let qi = 0

      while (qi < queue.length && running < total) {
        const index = queue[qi]
        const host = hostOf(index)

        if ((busy.get(host) ?? 0) >= perNode) {
          qi++
          continue
        }

        queue.splice(qi, 1)
        busy.set(host, (busy.get(host) ?? 0) + 1)
        running++
        set(index, { status: 'running' })
        void runOne(guests[index]).then(result => {
          set(index, result)
          busy.set(host, (busy.get(host) ?? 1) - 1)
          running--
          left--
          if (left === 0) settle()
          else pump()
        })
      }
    }

    pump()
  })
}
