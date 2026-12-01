import { useEffect, useMemo, useState } from 'react'

import { microsegApi } from '@/lib/microseg/api'
import type { MembershipGuestRef, MembershipMove, MembershipPreviewInput } from '@/lib/microseg/types'
import { MAX_POLICY_CONNECTIONS } from '@/lib/microseg/useMicrosegGroup'

/** The preview follows the draft after this pause: one request per burst of typing. */
export const PREVIEW_DEBOUNCE_MS = 400

/** Each cluster of a shared policy answers its own guests: every entry says which one. */
export type ClusterGuestRef = MembershipGuestRef & { connection_id: string }
export type ClusterMove = MembershipMove & { connection_id: string }

/** The dry runs of every cluster of the policy, put together. */
export type ClusterPreview = {
  /** At least one cluster answered a computed preview. */
  computed: boolean
  /** The clusters whose answer counts (computed); the others are not in the lists. */
  computedClusters: ReadonlySet<string>
  /** How many clusters were asked, and how many gave a computed answer: fewer means every count is partial. */
  total: number
  answered: number
  /** The clusters that failed or answered `computed: false`: their guests are in no list. */
  missing: string[]
  matches: ClusterGuestRef[]
  moves: ClusterMove[]
  deferred: ClusterGuestRef[]
  /** A cluster that answered knows no usable address of ProxCenter: a rule may place the ProxCenter VM there. */
  selfUnknown: boolean
}

export type PreviewState =
  | { status: 'incomplete' }
  | { status: 'loading' }
  | { status: 'failed' }
  | { status: 'ready'; preview: ClusterPreview }

const tag = <T extends object>(list: T[], connection_id: string) => list.map(x => ({ ...x, connection_id }))

/**
 * The dry run of a draft (a rule or a group) on EVERY cluster of the policy (the orchestrator's preview is scoped to the
 * cluster of the URL), asked `PREVIEW_DEBOUNCE_MS` after the last change; a slower answer never replaces a newer one.
 * Disabled (an incomplete draft): nothing is asked. A cluster that fails is left out; the state fails when all do.
 */
export function useMembershipPreview(connectionIds: readonly string[], enabled: boolean, input: MembershipPreviewInput): PreviewState {
  const idsKey = [...new Set(connectionIds.filter(Boolean))].slice(0, MAX_POLICY_CONNECTIONS).join('\n')
  const ids = useMemo(() => (idsKey ? idsKey.split('\n') : []), [idsKey])
  const key = JSON.stringify([ids, input])
  const [answer, setAnswer] = useState<{ key: string; state: PreviewState } | null>(null)
  useEffect(() => {
    if (!enabled || ids.length === 0) return undefined
    const controller = new AbortController()
    const timer = setTimeout(() => {
      // allSettled never rejects: every cluster's answer, refused or not, is read below.
      void Promise.allSettled(ids.map(id => microsegApi(id).previewMembership(input, controller.signal))).then(results => {
        if (controller.signal.aborted) return
        const preview: ClusterPreview = { computed: false, computedClusters: new Set(), total: ids.length, answered: 0, missing: [], matches: [], moves: [], deferred: [], selfUnknown: false }
        const computed = preview.computedClusters as Set<string>
        let answered = 0
        results.forEach((r, i) => {
          if (r.status !== 'fulfilled') { preview.missing.push(ids[i]); return }
          answered++
          preview.selfUnknown = preview.selfUnknown || r.value.self_unknown
          if (!r.value.computed) { preview.missing.push(ids[i]); return }
          computed.add(ids[i])
          preview.matches.push(...tag(r.value.matches, ids[i]))
          preview.moves.push(...tag(r.value.moves, ids[i]))
          preview.deferred.push(...tag(r.value.deferred, ids[i]))
        })
        preview.computed = computed.size > 0
        preview.answered = computed.size
        setAnswer({ key, state: answered === 0 ? { status: 'failed' } : { status: 'ready', preview } })
      })
    }, PREVIEW_DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
    // `key` stands for every input of the request.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled])
  if (!enabled || ids.length === 0) return { status: 'incomplete' }
  // An answer to an older draft is not shown: the preview reads as loading until the current one answers.
  return answer?.key === key ? answer.state : { status: 'loading' }
}
