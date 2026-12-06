// src/lib/vdc/hostNames.ts
// A vDC tenant neither chooses nor reads its hosts (lib/vdc/placement). The
// screens hide the host fields; this covers the free text that names one: an
// error Proxmox answered, or one ProxCenter recorded when an operation
// failed. The names are replaced where the text is served, never where it is
// stored, so the provider keeps the whole message.
import { getCurrentTenantId, DEFAULT_TENANT_ID } from '@/lib/tenant'
import { HOST_PLACEHOLDER } from '@/lib/vdc/hostPlaceholder'
import { getTenantInfrastructureScope } from '@/lib/tenant/infraScope'

type TenantInfraScope = Awaited<ReturnType<typeof getTenantInfrastructureScope>>

export { HOST_PLACEHOLDER }

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * `text` with every whole occurrence of a host name replaced. A longer word
 * that merely contains a name (pve10, pve1.lab, mypve1) is left alone.
 */
export function redactHostNames(text: string, hostNames: Iterable<string> | null | undefined): string {
  const names = [...new Set(hostNames ?? [])].filter(Boolean).sort((a, b) => b.length - a.length)
  if (!text || names.length === 0) return text

  // A name also starts after an encoded ":" or "/", as in the UPID of a request path.
  const pattern = new RegExp(`(?:(?<![A-Za-z0-9_.-])|(?<=%3[Aa]|%2[Ff]))(?:${names.map(escapeRegExp).join('|')})(?![A-Za-z0-9_]|[.-][A-Za-z0-9])`, 'g')

  return text.replace(pattern, HOST_PLACEHOLDER)
}

/**
 * The host names a tenant scope hides: every node of every cluster of its
 * vDCs. Null for the provider and for an MSP tenant, which read their hosts.
 */
export function hostNamesOfScope(infra: TenantInfraScope): string[] | null {
  if (infra.kind !== 'iaas') return null

  const names = new Set<string>()
  for (const nodes of infra.vdcScope?.nodesByConnection?.values() ?? []) {
    for (const node of nodes) names.add(node)
  }

  return [...names]
}

/**
 * The host names to hide from the caller, whatever vDC it is looking at.
 * Null for the provider and for an MSP tenant.
 */
export async function tenantHostNames(): Promise<string[] | null> {
  const tenantId = await getCurrentTenantId()
  if (!tenantId || tenantId === DEFAULT_TENANT_ID) return null

  return hostNamesOfScope(await getTenantInfrastructureScope(tenantId, { ignoreVdcContext: true }))
}

/**
 * `tenantHostNames`, for a place that must not fail on it: null as well when
 * the caller cannot be told (a job outside any request, a dead session).
 * Such a caller is refused by its route anyway.
 */
export async function tenantHostNamesOrNull(): Promise<string[] | null> {
  try {
    return await tenantHostNames()
  } catch {
    return null
  }
}

/**
 * `row` with the text of the named fields cleared of host names. The fields
 * are named one by one: an identifier the client sends back (a task UPID, the
 * `node` of a route) must stay whole. `hostNames` null leaves the row as is.
 */
export function redactHostNamesIn<T extends object>(row: T, fields: readonly (keyof T)[], hostNames: readonly string[] | null): T {
  if (!hostNames || !row) return row

  const out = { ...row }
  for (const field of fields) {
    const value = out[field]
    if (typeof value === 'string') out[field] = redactHostNames(value, hostNames) as T[keyof T]
  }

  return out
}

/**
 * `value` with every text it holds, at any depth, cleared of host names: a
 * parsed log, a list of runs. What sits under a key of `keep` stays whole,
 * for the identifiers the client sends back. `hostNames` null leaves the
 * value as is.
 */
export function redactHostNamesDeep<T>(value: T, hostNames: readonly string[] | null, keep: readonly string[] = []): T {
  if (!hostNames) return value

  const walk = (v: unknown): unknown => {
    if (typeof v === 'string') return redactHostNames(v, hostNames)
    if (Array.isArray(v)) return v.map(walk)
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.entries(v).map(([key, inner]) => [key, keep.includes(key) ? inner : walk(inner)]))
    }

    return v
  }

  return walk(value) as T
}

/** `row` with its `error` text cleared of host names; `hostNames` null leaves it whole. */
export function withoutHostNamesInError<T extends { error?: unknown }>(row: T, hostNames: readonly string[] | null): T {
  return redactHostNamesIn(row, ['error'], hostNames)
}

/**
 * A refusal as its caller may read it: the `error` and `message` of a JSON
 * error response, cleared of host names for a vDC tenant. Every other
 * response, and every response to the provider or an MSP tenant, is handed
 * back as it came. Never throws: the outcome is already decided.
 */
export async function withoutHostNamesInErrorResponse(res: Response): Promise<Response> {
  if (res.status < 400 || res.body === null) return res
  if (!(res.headers.get('content-type') ?? '').toLowerCase().includes('application/json')) return res

  const hostNames = await tenantHostNamesOrNull()
  if (!hostNames?.length) return res

  let payload: unknown
  try {
    payload = await res.clone().json()
  } catch {
    return res
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return res

  const body = payload as { error?: unknown; message?: unknown }
  const cleared = redactHostNamesIn(body, ['error', 'message'], hostNames)
  if (cleared.error === body.error && cleared.message === body.message) return res

  // The length of the first body no longer holds.
  const headers = new Headers(res.headers)
  headers.delete('content-length')

  return new Response(JSON.stringify(cleared), { status: res.status, statusText: res.statusText, headers })
}
