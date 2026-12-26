/**
 * How a pass of the reconciler follows something that goes through steps, and
 * asks its guest one question at a time (roadmap#285): the desktops prepared for
 * RDP (rdpSteps.ts) and the template builds (templateBuild.ts).
 *
 * Nothing ends on a time limit while a question is open, nor before it was asked
 * a few times in a row: time that went by without a pass (ProxCenter down, a long
 * queue) says nothing about it. All of this lives in memory.
 */

/** A pass goes on without an answer that takes longer; the next pass gets it. */
export const ANSWER_CUT_MS = 15_000
/** Questions in a row, answered or not, before a step may end on its limit. */
export const MIN_LOOKS = 3
/** Longer than this between two passes, and the count starts again. */
const LOOK_GAP_MS = 2 * 60_000
/** But not for ever: passes may always be that far apart. */
const MAX_GAPS = 3
/**
 * An open question protects its subject for this long: what the longest one asks of
 * the guest fits in, with little to spare. Three calls to the agent, each bounded at
 * 150 s, after one of 15 s that asks which system it runs, and maybe a read of the
 * template, of 8 s unless PVE_TIMEOUT_MS says otherwise. One more call needs more time here.
 */
const QUESTION_LIMIT_MS = 8 * 60_000

export interface StepMemory {
  /** The step this is about, and since when. */
  key: string
  /** Since when the passes of this process have it without a gap (past MAX_GAPS, gaps do not count), and when the last one did. */
  since: number
  seenAt: number
  /** Questions that ended since the last gap between two passes, and how many gaps were forgiven. */
  looks: number
  gaps: number
  /** The question under way, or whose answer came after its pass had gone on. */
  call?: { key: string; since: number; ended: boolean; answer: Promise<unknown> }
}

/** What is remembered of `id` in the step `key`. Another step: only a call still under way matters to it. */
export function stepMemory<M extends StepMemory>(store: Map<string, M>, id: string, key: string, now: number): M {
  const known = store.get(id)
  if (known?.key === key) return known
  const fresh: StepMemory = { key, since: now, seenAt: now, looks: 0, gaps: 0, call: known?.call }
  store.set(id, fresh as M)
  return fresh as M
}

/** A pass has it: whether one had it lately decides what its looks are worth. */
export function noteLook(mem: StepMemory, now: number) {
  // Another process may have had it meanwhile.
  if (now - mem.seenAt > LOOK_GAP_MS && mem.gaps < MAX_GAPS) Object.assign(mem, { since: now, looks: 0, gaps: mem.gaps + 1 })
  mem.seenAt = now
}

export const questionOpen = (mem: StepMemory) => mem.call !== undefined && !mem.call.ended

/** A question just ended, or is open still: may a step that is `late` end on its limit? */
export function mayEnd(mem: StepMemory, late: boolean, now: number): boolean {
  if (mem.call && !mem.call.ended) return late && now - mem.call.since >= QUESTION_LIMIT_MS
  mem.looks++
  return late && mem.looks >= MIN_LOOKS
}

/** Forgets what is in no step any more. */
export function sweepSteps(store: Map<string, StepMemory>, current: Set<string>) {
  for (const [id, m] of store) if (!current.has(id) && (!m.call || m.call.ended)) store.delete(id)
}

/**
 * The answer to `question`, or null when there is none yet: it failed, or took
 * longer than a pass waits. A question still open is not asked again: this pass,
 * or a later one, takes the answer when it comes.
 */
export function askOnce<T>(mem: StepMemory, now: () => number, question: () => Promise<T>, onError: (e: unknown) => void): Promise<T | null> {
  if (mem.call && mem.call.key !== mem.key) {
    if (!mem.call.ended) return Promise.resolve(null)
    mem.call = undefined
  }
  if (!mem.call) {
    const call = { key: mem.key, since: now(), ended: false, answer: Promise.resolve<unknown>(null) }
    call.answer = question()
      .catch(e => {
        onError(e)
        return null
      })
      .finally(() => { call.ended = true })
    mem.call = call
  }
  const { answer } = mem.call
  return new Promise(resolve => {
    let cut = false
    const timer = setTimeout(() => { cut = true; resolve(null) }, ANSWER_CUT_MS)
    void answer.then(value => {
      if (cut) return
      clearTimeout(timer)
      mem.call = undefined
      resolve(value as T | null)
    })
  })
}
