/**
 * Budget of the desktop previews per Proxmox node (roadmap#285): a capture is
 * an SSH `qm monitor` on the node, so at most one runs per node at a time and
 * two starts are at least VDI_PREVIEW_NODE_INTERVAL_MS apart (default 2000).
 * In memory and per process, like the rate buckets.
 */
const DEFAULT_INTERVAL_MS = 2000

type NodeState = { inFlight: boolean; startedAt: number }

const nodes = new Map<string, NodeState>()

function intervalMs(): number {
  const n = Number(process.env.VDI_PREVIEW_NODE_INTERVAL_MS)
  return Number.isFinite(n) && n >= 0 && process.env.VDI_PREVIEW_NODE_INTERVAL_MS?.trim() ? n : DEFAULT_INTERVAL_MS
}

export function acquirePreviewSlot(
  connectionId: string,
  node: string,
  nowMs: number,
): { ok: true; release: () => void } | { ok: false; retryAfterS: number } {
  const key = `${connectionId}\u0000${node}`
  const state = nodes.get(key)
  if (state?.inFlight) return { ok: false, retryAfterS: 1 }
  if (state) {
    const wait = intervalMs() - (nowMs - state.startedAt)
    if (wait > 0) return { ok: false, retryAfterS: Math.max(1, Math.ceil(wait / 1000)) }
  }
  const mine: NodeState = { inFlight: true, startedAt: nowMs }
  nodes.set(key, mine)
  let released = false
  return {
    ok: true,
    release: () => {
      if (released) return
      released = true
      mine.inFlight = false
    },
  }
}

export function _resetPreviewBudget(): void {
  nodes.clear()
}
