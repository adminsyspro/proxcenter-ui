// PURE data module: imported by BOTH the proxy (D7) and
// principal.ts (D8). NO DB access, ever.
// Single source of truth for: the proxy derogation, the authorization
// (getPrincipal step 10), the OpenAPI generation and the contract tests.
// One module per domain; this index assembles them and holds the matchers
// that read the whole list.
import { BACKUP_ENTRIES } from "./backups"
import { FIREWALL_ENTRIES } from "./firewall"
import { HA_ENTRIES } from "./ha"
import { IDENTITY_ENTRIES } from "./identity"
import { K8S_ENTRIES } from "./kubernetes"
import { MCP_ENTRIES } from "./mcp"
import { _matchAgainst, isWriteEntry, matchEntryParams, type AllowlistMatch } from "./matcher"
import { MONITORING_ENTRIES } from "./monitoring"
import { NETWORK_ENTRIES } from "./network"
import { POOLS_ENTRIES } from "./pools"
import { STORAGE_ENTRIES } from "./storage"
import { TEMPLATE_ENTRIES } from "./templates"
import { ACCESS_ENTRIES, TENANT_ENTRIES, VDC_ENTRIES } from "./tenancy"
import { ACCESS_WRITE_ENTRIES, VDC_WRITE_ENTRIES, VDC_WRITE_READ_ENTRIES } from "./tenancyWrite"
import { SCOPE_PARTS, withScopeParts } from "../scopes"
import type { AllowlistEntry, HttpMethod } from "./types"
import { VM_ENTRIES } from "./vms"

export type {
  AllowlistEntry, AllowlistQueryParam, ApiTag, BodyOrQueryField, GuestScopeSpec, HttpMethod,
} from "./types"
export {
  _matchAgainst, isRejectedPath, isWriteEntry, matchEntryParams, matchesEntry, type AllowlistMatch,
} from "./matcher"

const PART_IDS = new Set(Object.values(SCOPE_PARTS).flatMap(parts => Object.keys(parts)))

/**
 * A write scope opens the GET neighbours of its routes, and so do its parts
 * (issue #1637). A read entry that already names a part is left as written.
 */
function openToScopeParts(entry: AllowlistEntry): AllowlistEntry {
  if (isWriteEntry(entry) || entry.requiredScopes.some(scope => PART_IDS.has(scope))) return entry
  return { ...entry, requiredScopes: withScopeParts(entry.requiredScopes) }
}

const ENTRIES: AllowlistEntry[] = [
  ...MONITORING_ENTRIES, ...VM_ENTRIES, ...BACKUP_ENTRIES, ...STORAGE_ENTRIES, ...HA_ENTRIES, ...POOLS_ENTRIES,
  ...NETWORK_ENTRIES, ...FIREWALL_ENTRIES, ...TENANT_ENTRIES, ...VDC_ENTRIES, ...ACCESS_ENTRIES,
  ...VDC_WRITE_ENTRIES, ...VDC_WRITE_READ_ENTRIES, ...ACCESS_WRITE_ENTRIES, ...IDENTITY_ENTRIES, ...TEMPLATE_ENTRIES,
  ...K8S_ENTRIES, ...MCP_ENTRIES,
]

export const PUBLIC_API_ALLOWLIST: AllowlistEntry[] = ENTRIES.map(openToScopeParts)

const ENTRIES_BY_ID = new Map(PUBLIC_API_ALLOWLIST.map(e => [e.id, e]))

export function getAllowlistEntryById(id: string): AllowlistEntry | null {
  return ENTRIES_BY_ID.get(id) ?? null
}

/** THE single shared matcher: the proxy and getPrincipal both use it. */
export function matchPublicApiPath(pathname: string, method: string): AllowlistMatch {
  return _matchAgainst(PUBLIC_API_ALLOWLIST, pathname, method)
}

/** Methods an allowlisted path answers to (any method), for 405 handling. */
export function allowedMethodsForPath(pathname: string): HttpMethod[] {
  const methods: HttpMethod[] = []
  for (const entry of PUBLIC_API_ALLOWLIST) {
    if (!methods.includes(entry.method) && matchEntryParams(entry, pathname) !== null) methods.push(entry.method)
  }
  return methods
}

/** Value of the Allow header for a path: its entry methods, plus HEAD when GET is present. Empty string when unlisted. */
export function allowHeaderForPath(pathname: string): string {
  const methods: string[] = allowedMethodsForPath(pathname)
  return (methods.includes("GET") ? [...methods, "HEAD"] : methods).join(", ")
}
