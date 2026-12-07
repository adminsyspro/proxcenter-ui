import { useEffect, useState } from 'react'
import { OPERATION_POLL_MS } from './helmUi'
import { helmBase } from './chartUi'

export type HelmOperationState = 'idle' | 'queued' | 'running' | 'succeeded' | 'failed' | 'lost'

/** What is known of an operation: its state, and Helm's message of a failure. */
export interface HelmOperation { status: HelmOperationState; error?: string }

const ENDED = new Set(['succeeded', 'failed'])

/**
 * The state of a Helm operation, asked at once then every OPERATION_POLL_MS
 * until it ends. A 404 means the orchestrator no longer knows it (restarted):
 * `lost`. A network error or another failure is asked again.
 */
export function useHelmOperation(clusterId: string, opId: string | null): HelmOperation {
  const [seen, setSeen] = useState<({ opId: string } & HelmOperation) | null>(null)

  useEffect(() => {
    if (!opId) return
    let stopped = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const poll = async () => {
      const res = await fetch(`${helmBase(clusterId)}/operations/${encodeURIComponent(opId)}`, { cache: 'no-store' }).catch(() => null)
      if (stopped) return
      if (res?.status === 404) { setSeen({ opId, status: 'lost' }); return }
      const op = res?.ok ? await res.json().catch(() => null) : null
      if (stopped) return
      const status = op?.status
      if (status === 'queued' || status === 'running' || ENDED.has(status)) {
        setSeen({ opId, status, ...(typeof op.error === 'string' && op.error ? { error: op.error } : {}) })
        if (ENDED.has(status)) return
      }
      timer = setTimeout(() => { void poll() }, OPERATION_POLL_MS)
    }
    void poll()
    return () => { stopped = true; clearTimeout(timer) }
  }, [clusterId, opId])

  if (!opId) return { status: 'idle' }
  if (seen?.opId !== opId) return { status: 'queued' }
  return seen.error ? { status: seen.status, error: seen.error } : { status: seen.status }
}
