import type { ConnectionSourceData } from '../types'

/**
 * The connections the dashboard payload lets this user see, by id, with the
 * name to show. `nodes` is RBAC-filtered, `clusters` is not: a connection is
 * only kept when one of its nodes is visible, and `clusters` only lends the
 * PVE cluster name to a connection its nodes left unnamed.
 */
export function visibleConnectionNames(data: ConnectionSourceData | null | undefined): Map<string, string> {
  const names = new Map<string, string>()

  for (const n of data?.nodes || []) {
    const id = n.connectionId || n.connId

    if (id && !names.has(id)) names.set(id, n.connection || n.connName || id)
  }
  for (const cl of data?.clusters || []) {
    if (names.has(cl.id) && names.get(cl.id) === cl.id && cl.name) names.set(cl.id, cl.name)
  }

  return names
}
