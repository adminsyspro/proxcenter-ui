// src/lib/rbac/guestCreation.ts
//
// The right to create a guest on a cluster, the same for the creation dialog
// and for a template deployment: vm.create on the connection, or for a caller
// scoped to guests (vm, tag, pool), a guest already on it, the new one being
// then kept in one of the caller's pools (issue #262).

import { NextResponse } from 'next/server'

import { checkPermission, getRequestGuestScopePerimeter, PERMISSIONS, type GuestScopePerimeter } from '@/lib/rbac'

export async function guestCreationAccess(
  connectionId: string,
): Promise<{ denied: Response } | { denied: null; perimeter: GuestScopePerimeter | null }> {
  const denied = await checkPermission(PERMISSIONS.VM_CREATE, 'connection', connectionId)
  if (!denied) return { denied: null, perimeter: null }

  const perimeter = await getRequestGuestScopePerimeter(connectionId, PERMISSIONS.VM_CREATE)
  if (!perimeter?.holdsPermission || !perimeter.hasVisibleGuests) return { denied }

  return { denied: null, perimeter }
}

/**
 * The pool of the new guest. Outside its pools, a scoped creator would lose
 * sight of the guest as soon as it exists; a single pool is applied implicitly.
 */
export function guestCreationPool(
  perimeter: GuestScopePerimeter | null,
  requested: string,
): { refused: Response } | { refused: null; pool: string } {
  if (!perimeter?.restricted) return { refused: null, pool: requested }
  const refuse = (error: string, status: number) => ({ refused: NextResponse.json({ error }, { status }) })

  if (requested) {
    return perimeter.pools.has(requested) ? { refused: null, pool: requested } : refuse('Resource pool outside your scope', 403)
  }
  if (perimeter.pools.size === 1) return { refused: null, pool: [...perimeter.pools][0] }
  return refuse('A resource pool within your scope is required', 400)
}
