// src/lib/vdc/placementCode.ts
// The refusal a vDC tenant's creation gets when its host can no longer take
// the guest (lib/vdc/placement). Client-safe: the dialogs ask the server for
// a new host when they meet it, and keep what the tenant typed.

export const VDC_PLACEMENT_UNAVAILABLE = 'VDC_PLACEMENT_UNAVAILABLE'

export function isPlacementUnavailable(body: unknown): boolean {
  return !!body && typeof body === 'object' && (body as { code?: unknown }).code === VDC_PLACEMENT_UNAVAILABLE
}
