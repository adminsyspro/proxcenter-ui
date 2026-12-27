// src/lib/rbac/connectionReach.ts
//
// Which clusters a permission reaches as a whole. `checkPermission(X)` with no
// resource answers "does the caller hold X somewhere": enough to open a list,
// never to act on a given cluster. The objects kept fleet-wide (DRS rules,
// event rules, rolling updates, reports) name their cluster in the row, so
// their routes judge it here, once for a whole list.

import { getCurrentRbacInfraScope } from '@/lib/rbac'

export interface ConnectionReach {
  /** Nothing narrows the permission: an object bound to no cluster is reached too. */
  all: boolean
  /** Whether the permission holds on this whole cluster (a node or a guest of it is not enough). */
  has: (connectionId: unknown) => boolean
}

export async function connectionReach(permission: string): Promise<ConnectionReach> {
  const scope = await getCurrentRbacInfraScope(permission)
  if (scope === null) return { all: true, has: () => true }

  return { all: false, has: id => typeof id === 'string' && scope.fullConnections.has(id) }
}
