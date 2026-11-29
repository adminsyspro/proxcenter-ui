import { useEffect, useState } from 'react'

import { microsegApi } from '@/lib/microseg/api'
import type { MembershipPreview, MembershipPreviewInput } from '@/lib/microseg/types'

/** The preview follows the draft after this pause: one request per burst of typing. */
export const PREVIEW_DEBOUNCE_MS = 400

export type PreviewState =
  | { status: 'incomplete' }
  | { status: 'loading' }
  | { status: 'failed' }
  | { status: 'ready'; preview: MembershipPreview }

/**
 * The dry run of a draft (a rule or a group), asked of the orchestrator `PREVIEW_DEBOUNCE_MS` after the last change; a
 * slower answer never replaces a newer one. Disabled (an incomplete draft): nothing is asked.
 */
export function useMembershipPreview(connectionId: string, enabled: boolean, input: MembershipPreviewInput): PreviewState {
  const key = JSON.stringify(input)
  const [answer, setAnswer] = useState<{ key: string; state: PreviewState } | null>(null)
  useEffect(() => {
    if (!enabled) return undefined
    const controller = new AbortController()
    const timer = setTimeout(() => {
      microsegApi(connectionId)
        .previewMembership(input, controller.signal)
        .then(preview => { if (!controller.signal.aborted) setAnswer({ key, state: { status: 'ready', preview } }) })
        .catch(() => { if (!controller.signal.aborted) setAnswer({ key, state: { status: 'failed' } }) })
    }, PREVIEW_DEBOUNCE_MS)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
    // `key` stands for every field of `input`.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled, connectionId])
  if (!enabled) return { status: 'incomplete' }
  // An answer to an older draft is not shown: the preview reads as loading until the current one answers.
  return answer?.key === key ? answer.state : { status: 'loading' }
}
