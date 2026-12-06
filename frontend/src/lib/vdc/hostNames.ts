// src/lib/vdc/hostNames.ts
// A vDC tenant neither chooses nor reads its hosts (lib/vdc/placement). The
// screens hide the host fields; this covers the free text that names one: an
// error Proxmox answered, or one ProxCenter recorded when an operation
// failed. The names are replaced where the text is served, never where it is
// stored, so the provider keeps the whole message.
import { getCurrentTenantId, DEFAULT_TENANT_ID } from '@/lib/tenant'
import { getTenantInfrastructureScope } from '@/lib/tenant/infraScope'

/** What a vDC tenant reads in place of a host name. */
export const HOST_PLACEHOLDER = '(host)'

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * `text` with every whole occurrence of a host name replaced. A longer word
 * that merely contains a name (pve10, pve1.lab, mypve1) is left alone.
 */
export function redactHostNames(text: string, hostNames: Iterable<string>): string {
  const names = [...new Set(hostNames)].filter(Boolean).sort((a, b) => b.length - a.length)
  if (!text || names.length === 0) return text

  const pattern = new RegExp(`(?<![A-Za-z0-9_.-])(?:${names.map(escapeRegExp).join('|')})(?![A-Za-z0-9_]|[.-][A-Za-z0-9])`, 'g')

  return text.replace(pattern, HOST_PLACEHOLDER)
}

/**
 * The host names to hide from the caller: every node of every cluster its
 * vDCs sit on, whatever vDC it is looking at. Null for the provider and for
 * an MSP tenant, which read their hosts.
 */
export async function tenantHostNames(): Promise<string[] | null> {
  const tenantId = await getCurrentTenantId()
  if (!tenantId || tenantId === DEFAULT_TENANT_ID) return null

  const infra = await getTenantInfrastructureScope(tenantId, { ignoreVdcContext: true })
  if (infra.kind !== 'iaas') return null

  const names = new Set<string>()
  for (const nodes of infra.vdcScope?.nodesByConnection?.values() ?? []) {
    for (const node of nodes) names.add(node)
  }

  return [...names]
}

/** `row` with its `error` text cleared of host names; `hostNames` null leaves it whole. */
export function withoutHostNamesInError<T extends { error?: unknown }>(row: T, hostNames: readonly string[] | null): T {
  if (!hostNames || typeof row?.error !== 'string') return row

  return { ...row, error: redactHostNames(row.error, hostNames) }
}
