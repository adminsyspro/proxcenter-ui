/**
 * Defense-in-depth scope injection for orchestrator alert rules.
 *
 * The Go orchestrator is not tenant-aware: rules fire on every event
 * matching the rule's filters. To stop a vDC tenant's rule from
 * triggering on a neighbour tenant's VMs we pin `node_pattern` to the
 * vDC's allowed nodes before forwarding the body to the orchestrator.
 *
 * **Limited in typical MSP deployments**: when several vDCs share the
 * same cluster nodes (the common layout), every vDC has every node in
 * its scope and the injected pattern matches all cluster events — same
 * as no pattern. The real isolation in that layout is by PVE pool,
 * which the orchestrator's rule schema doesn't support. Final
 * cross-tenant safety lives in the visibility filter
 * (`@/lib/alerts/visibility.ts`), which checks pool membership per alert.
 *
 * Provider (default) tenants are left alone — they intentionally see
 * everything and the rule form lets them set node_pattern explicitly.
 */

import { DEFAULT_TENANT_ID } from "@/lib/tenant"
import { getTenantInfrastructureScope, maskingScope } from "@/lib/tenant/infraScope"
import { getVdcScope } from "@/lib/vdc/scope"

/**
 * A rule as the caller may read it. The pattern pinned below names the nodes
 * of the provider's cluster: a vDC tenant neither chose it nor needs it, and
 * it is written again on every update.
 */
export function ruleForCaller<T>(rule: T, isVdcTenant: boolean): T {
  if (!isVdcTenant || !rule || typeof rule !== 'object') return rule
  const { node_pattern: _pinned, ...rest } = rule as T & { node_pattern?: string }
  return rest as T
}

/** The same for one rule, from the tenant: the provider's needs no lookup. */
export async function ruleAnswer<T>(rule: T, tenantId: string): Promise<T> {
  if (tenantId === DEFAULT_TENANT_ID) return rule
  const infra = await getTenantInfrastructureScope(tenantId, { ignoreVdcContext: true })
  return ruleForCaller(rule, maskingScope(infra) !== null)
}

/**
 * Pin `body.node_pattern` to a regex matching only the vDC's nodes for
 * this connection. Mutates the body in place and returns it.
 *
 * No-op when:
 * - the caller is the provider tenant
 * - no connection_id is set (the orchestrator wouldn't fire anyway)
 * - the vDC has no nodes recorded for that connection (can't form a pattern)
 */
export async function injectVdcNodeScope(
  body: { connection_id?: string; node_pattern?: string },
  tenantId: string
): Promise<void> {
  if (tenantId === DEFAULT_TENANT_ID) return
  if (!body.connection_id) return

  // Enforcement surface: node-pinning must see the tenant's FULL union —
  // a client-controlled view cookie must never disarm cross-tenant
  // isolation (a conn-B rule created while browsing context A would
  // otherwise skip pinning and fire on other tenants' nodes).
  const vdcScope = await getVdcScope(tenantId, { ignoreVdcContext: true })
  const allowedNodes = vdcScope?.nodesByConnection.get(body.connection_id)
  if (!allowedNodes || allowedNodes.size === 0) return

  const escaped = [...allowedNodes].map(n => n.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`))
  body.node_pattern = `^(${escaped.join('|')})$`
}
