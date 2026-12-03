// Values of an SDN object as they will be after the next apply.
//
// With `?pending=1` Proxmox keeps the applied values at the top level and
// puts the staged ones in `pending`; a zone or VNet never applied (`state:
// "new"`) has its values in `pending` only.

export type SdnObjectState = 'new' | 'changed' | 'deleted'

export function effectiveSdnObject<T extends Record<string, unknown>>(obj: T): T {
  const pending = obj?.pending
  if (!pending || typeof pending !== 'object' || Array.isArray(pending)) return obj
  return { ...obj, ...(pending as Record<string, unknown>) }
}

export function sdnObjectState(obj: { state?: unknown } | null | undefined): SdnObjectState | null {
  const s = obj?.state
  return s === 'new' || s === 'changed' || s === 'deleted' ? s : null
}
