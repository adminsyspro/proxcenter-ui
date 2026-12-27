import type { CloneVmParams } from '@/components/hardware/CloneVmDialog'
import { fetchJsonResult, jsonInit } from '@/lib/api/fetchJsonSafe'
import { gpuContingentMessage } from '@/lib/gpu/contingentErrors'

export interface CloneSource {
  connId: string
  node: string
  type: string
  vmid: string
}

/**
 * Starts the clone the dialog describes and resolves with the UPID of its
 * Proxmox task, null when the server gave none. Throws with the message to
 * show when the clone was refused.
 */
export async function cloneGuest(
  source: CloneSource,
  params: CloneVmParams,
  t: Parameters<typeof gpuContingentMessage>[0],
): Promise<string | null> {
  const path = [source.connId, 'guests', source.type, source.node, source.vmid].map(encodeURIComponent).join('/')
  const result = await fetchJsonResult<string>(`/api/v1/connections/${path}/clone`, jsonInit('POST', {
    newid: params.newVmid,
    target: params.targetNode,
    name: params.name || undefined,
    storage: params.targetStorage,
    format: params.format,
    pool: params.pool,
    full: params.full ? 1 : 0,
    snapname: params.snapname,
    ha: params.ha,
  }))

  if (!result.ok) {
    // A vDC quota refusal names the limits reached apart from its message.
    const { violations } = (result.body ?? {}) as { violations?: unknown }
    const reasons = Array.isArray(violations) ? violations.join('; ') : ''
    const message = gpuContingentMessage(t, result.body) || result.error || `HTTP ${result.status}`

    throw new Error(reasons ? `${message} (${reasons})` : message)
  }

  return typeof result.data === 'string' && result.data.startsWith('UPID:') ? result.data : null
}
