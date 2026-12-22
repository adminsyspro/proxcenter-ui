// Route-boundary guards every API token request goes through BEFORE its
// handler (spec 4.3/4.4), plus the centralized journal of token writes and
// refusals. Session callers never reach this module (routeGuard passes them
// through). Ids read from the path are the RAW matcher params, decoded here
// exactly once, the same decoding Next applies to the handler's own params.
import { headers } from "next/headers"

import { rejectionToResponse, type Principal, type PrincipalRejection } from "@/lib/auth/principal"
import { getConnectionById } from "@/lib/connections/getConnection"
import { grantsPermission } from "@/lib/rbac"
import { getTenantInfrastructureScope, type InfraScope } from "@/lib/tenant/infraScope"
import { checkTenantGuestsScope } from "@/lib/vdc/guestScope"

import { isWriteEntry, type AllowlistEntry, type BodyOrQueryField, type GuestScopeSpec } from "./allowlist"
import { creatorStillHolds, creatorStillHoldsPermission } from "./creatorCheck"
import { resolveVisibleConnectionIds } from "./scope"
import { readsAdminData } from "./scopes"
import { extractTokenPrefix } from "./tokenCrypto"

const NOT_IN_SCOPE = "Connection not in token scope"
const CLUSTER_OBJECT = "Cluster-level object not available to a vDC tenant token"
const GUEST_OUTSIDE = "Guest outside your vDC scope"
const CREATOR_LOST = "Token creator no longer holds this right"
const SCOPE_UNVERIFIABLE = "Unable to verify token scope"
export const FLEET_ONLY = "This operation reaches every connection: it needs a token not restricted to connections"

type FieldReader = (field: BodyOrQueryField) => Promise<unknown[]>

/** HEAD rides on GET, as in the matcher and getPrincipal step 4. */
function normalizeMethod(method: string): string {
  const upper = method.toUpperCase()
  return upper === "HEAD" ? "GET" : upper
}

/** Decoded segment value, or null when absent, empty or a malformed escape (fail closed). */
function decodeParam(params: Record<string, string>, name: string): string | null {
  const raw = params[name]
  if (!raw) return null
  try {
    return decodeURIComponent(raw) || null
  } catch {
    return null
  }
}

/**
 * A path param still escaped once decoded (%252e, %2525) or not decodable at
 * all: the handler, which gets Next's decoded params and may decode again,
 * would not see the value the guard checked. Refused, every segment.
 */
function hasResidualEscape(params: Record<string, string>): boolean {
  return Object.values(params).some(raw => {
    try {
      return decodeURIComponent(raw).includes("%")
    } catch {
      return true
    }
  })
}

/** "connId:type:node:vmid", same format as the routes' parseVmKey. */
function parseVmKey(value: string | null): { connection: string; type: string; node: string; vmid: string } | null {
  const parts = value ? value.split(":") : []
  if (parts.length !== 4 || parts.some(p => !p)) return null
  return { connection: parts[0], type: parts[1], node: parts[2], vmid: parts[3] }
}

/**
 * Body fields come from a clone (the handler always gets the body intact),
 * parsed once; a non-JSON or empty body simply yields no value. Query fields
 * return every repeated value. Absent, null and "" all mean "no value".
 */
function fieldReader(req: Request): FieldReader {
  let body: Promise<Record<string, unknown> | null> | null = null
  const query = new URL(req.url).searchParams
  return async field => {
    if (field.source === "query") return query.getAll(field.field).filter(v => v !== "")
    if (!body) {
      body = req.clone().json().then(
        parsed => (parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null),
        () => null,
      )
    }
    const value = (await body)?.[field.field]
    return value === undefined || value === null || value === "" ? [] : [value]
  }
}

/** Connection ids named by the entry's primary location; null = the entry declares none. */
async function primaryConnections(
  entry: AllowlistEntry,
  params: Record<string, string>,
  readField: FieldReader,
): Promise<{ values: unknown[]; malformed: boolean } | null> {
  if (entry.connectionSegment) {
    const id = decodeParam(params, entry.connectionSegment)
    return id ? { values: [id], malformed: false } : { values: [], malformed: true }
  }
  if (entry.vmKeySegment) {
    const key = parseVmKey(decodeParam(params, entry.vmKeySegment))
    return key ? { values: [key.connection], malformed: false } : { values: [], malformed: true }
  }
  if (entry.connectionField) return { values: await readField(entry.connectionField), malformed: false }
  return null
}

/** The guest(s) an entry targets; vmids empty = nothing the guard can confine. Null = malformed path. */
async function guestTargets(
  spec: GuestScopeSpec,
  params: Record<string, string>,
  readField: FieldReader,
): Promise<{ connection: string; type: string | null; node: string | null; vmids: string[]; allowMovedNode?: true } | null> {
  if ("vmKey" in spec) {
    const key = parseVmKey(decodeParam(params, spec.vmKey))
    return key ? { connection: key.connection, type: key.type, node: key.node, vmids: [key.vmid] } : null
  }
  const connection = decodeParam(params, spec.connection)
  if (!connection) return null
  if ("vmidField" in spec) {
    // PVE accepts a comma-separated vmid list (vzdump): every guest is checked,
    // and anything that is not a plain vmid confines nothing, so it is refused.
    const vmids: string[] = []
    for (const value of await readField(spec.vmidField)) {
      if (typeof value !== "string" && typeof value !== "number") return { connection, type: null, node: null, vmids: [] }
      for (const part of String(value).split(",").map(p => p.trim())) {
        if (!/^\d+$/.test(part)) return { connection, type: null, node: null, vmids: [] }
        vmids.push(part)
      }
    }
    return { connection, type: null, node: null, vmids }
  }
  const type = decodeParam(params, spec.type)
  const node = decodeParam(params, spec.node)
  const vmid = decodeParam(params, spec.vmid)
  return type && node && vmid ? { connection, type, node, vmids: [vmid], allowMovedNode: spec.allowMovedNode } : null
}

type Deny = (rejection?: PrincipalRejection) => Promise<Response>

/**
 * Token-only guards, in the spec order: (1) forwarded method, (1b) no path
 * param still escaped once decoded, (1c) fleet-wide operations need an
 * unrestricted token, (2) primary connection, (3) secondary
 * connections, (4) cluster objects vs vDC tenant, (5) guest vDC scope,
 * (6) live creator check on writes. Null = proceed; otherwise the refusal to
 * send, already journaled as apitoken.denied. A lookup that throws (perimeter,
 * tenant scope, guest scope) is a journaled 503, never a pass nor a bare 500.
 */
export async function runTokenEntryGuards(
  entry: AllowlistEntry,
  principal: Principal,
  req: Request,
  params: Record<string, string>,
): Promise<Response | null> {
  const deny: Deny = async rejection => {
    await auditTokenDenied(rejection, { tokenId: principal.tokenId, entryId: entry.id })
    return rejectionToResponse(rejection)
  }
  try {
    return await evaluateGuards(entry, principal, req, params, deny)
  } catch (e) {
    console.error("[api-tokens] token scope lookup failed, denying:", (e as Error)?.message ?? e)
    return deny({ status: 503, body: { error: SCOPE_UNVERIFIABLE } })
  }
}

async function evaluateGuards(
  entry: AllowlistEntry,
  principal: Principal,
  req: Request,
  params: Record<string, string>,
  deny: Deny,
): Promise<Response | null> {
  const notInScope = (connection: unknown) =>
    deny({ status: 403, body: { error: NOT_IN_SCOPE, connection: typeof connection === "string" ? connection : null } })

  // (1) The handler serving this request must answer the method the token
  //     was authorized for (getPrincipal step 4 checked the forwarded one).
  const hdrs = await headers()
  const forwarded = hdrs.get("x-pxc-method")
  if (!forwarded || normalizeMethod(forwarded) !== normalizeMethod(req.method)) return deny()

  // (1b) Path params are decoded exactly once: a value still escaped after
  //      that decode is refused like a malformed escape.
  if (hasResidualEscape(params)) return deny()

  // (1c) An operation that reaches the whole fleet is refused to a token
  //      restricted to some connections: its perimeter could not hold.
  if (entry.perimeter === "fleet" && principal.connectionIds !== null) {
    return deny({ status: 403, body: { error: FLEET_ONLY } })
  }

  const readField = fieldReader(req)
  let visible: Set<string> | null = null
  const isVisible = async (id: unknown): Promise<boolean> => {
    if (!visible) visible = await resolveVisibleConnectionIds(principal)
    return typeof id === "string" && visible.has(id)
  }

  // (2) Primary connection, wherever the entry declares it. A declared body or
  //     query field that is absent names nothing the guard can check: refused.
  const primary = await primaryConnections(entry, params, readField)
  if (primary) {
    if (primary.malformed) return deny()
    if (primary.values.length === 0) return notInScope(null)
    for (const id of primary.values) {
      if (!(await isVisible(id))) return notInScope(id)
    }
  }

  // (3) Any other connection the request names (body or query), same perimeter.
  for (const field of entry.secondaryConnections ?? []) {
    for (const id of await readField(field)) {
      if (!(await isVisible(id))) return notInScope(id)
    }
  }

  let infra: InfraScope | null = null
  const isIaas = async (): Promise<boolean> => {
    if (!infra) infra = await getTenantInfrastructureScope(principal.tenantId, { ignoreVdcContext: true })
    return infra.kind === "iaas"
  }

  // (4) A vDC tenant never touches cluster- or node-level objects of a
  //     connection it does not own (an msp tenant owns its connections).
  if (entry.clusterObject && (await isIaas())) {
    return deny({ status: 403, body: { error: CLUSTER_OBJECT } })
  }

  // (5) A vDC tenant only reaches guests inside its own vDC pools.
  if (entry.guestScope && (await isIaas())) {
    const target = await guestTargets(entry.guestScope, params, readField)
    if (!target) return deny()
    if (!(await isVisible(target.connection))) return notInScope(target.connection)
    if (target.vmids.length === 0) return deny({ status: 403, body: { error: GUEST_OUTSIDE } })
    let conn: Awaited<ReturnType<typeof getConnectionById>>
    try {
      conn = await getConnectionById(target.connection, principal.tenantId)
    } catch {
      return deny({ status: 503, body: { error: "Unable to verify guest vDC scope" } })
    }
    const refused = await checkTenantGuestsScope(
      principal.tenantId, conn, target.connection, target.type, target.node, target.vmids, target.allowMovedNode === true,
    )
    if (refused) {
      const body = await refused.clone().json().catch(() => ({ error: GUEST_OUTSIDE }))
      await auditTokenDenied({ status: refused.status, body }, { tokenId: principal.tokenId, entryId: entry.id })
      return refused
    }
  }

  // (6) Writes, and reads through an admin read scope (users, roles,
  //     tenants, provider settings): the creator must still hold the rights
  //     of the entry's scope, and every secondary permission the handler may
  //     check that the token holds (a creator stripped of vm.delete must not
  //     keep it through a vms:delete token). A failing check (DB error) is a
  //     deny, never a pass.
  const checkedScopes = creatorCheckedScopesOf(entry, principal)
  if (checkedScopes.length > 0) {
    const token = {
      tokenId: principal.tokenId ?? "",
      tenantId: principal.tenantId,
      creatorUserId: principal.creatorUserId ?? null,
      ...(principal.serviceAccountId ? { serviceAccountId: principal.serviceAccountId } : {}),
      connectionIds: principal.connectionIds,
    }
    const verdict = async (check: () => Promise<boolean>): Promise<boolean> => {
      try {
        return !!principal.tokenId && await check()
      } catch (e) {
        console.error("[api-tokens] creator check failed, denying:", (e as Error)?.message ?? e)
        return false
      }
    }
    for (const scope of checkedScopes) {
      if (!(await verdict(() => creatorStillHolds(token, scope)))) {
        return deny({ status: 403, body: { error: CREATOR_LOST, scope } })
      }
    }
    for (const permission of entry.secondaryPermissions ?? []) {
      if (!principal.permissions || !grantsPermission(principal.permissions, permission)) continue
      if (!(await verdict(() => creatorStillHoldsPermission(token, permission)))) {
        return deny({ status: 403, body: { error: CREATOR_LOST, permission } })
      }
    }
  }

  return null
}

/**
 * The scopes whose creator rights the call relies on. A write entry names
 * one scope, or a whole scope and the part of it that covers the route (issue
 * #1637): the ones the token carries are checked, never the whole scope for a
 * token that only holds the part. A read entry accepts any of its scopes, and the token
 * may carry several of them, each bringing permissions the handler checks:
 * every scope reading administration data (readsAdminData: the admin read
 * scopes and vdcs:write) the token carries among them is checked, so a scope
 * that only opens the route (nodes:read) never shields another that supplies
 * the right (ipam:read). Other write scopes on a read entry keep their
 * historical rule (task-status polls with any).
 */
function creatorCheckedScopesOf(entry: AllowlistEntry, principal: Principal): string[] {
  // A service account token is bound by its account on every scope it uses
  // (issue #1404): each one it carries that opens the entry is checked.
  if (isWriteEntry(entry) || principal.serviceAccountId) {
    const carried = entry.requiredScopes.filter(scope => principal.scopes?.includes(scope))
    // getPrincipal already refused a token carrying none; never skip the check on a write.
    return carried.length > 0 || !isWriteEntry(entry) ? carried : entry.requiredScopes.slice(0, 1)
  }
  return entry.requiredScopes.filter(scope => principal.scopes?.includes(scope) && readsAdminData(scope))
}

const isUpid = (value: unknown): value is string => typeof value === "string" && value.startsWith("UPID:")

/**
 * The PVE task ids of a JSON response: `data` itself, or `data.upid` (the
 * /guests/{vmid} envelope), as `upid`; and, for a multi-task answer
 * (backup-job-run), every `data.tasks[].upid` as `upids`.
 *
 * Anti-forgery invariant (Ruling 18): task-status lets a token read any task
 * journaled here as its own, so these values must come from Proxmox only. A
 * token-reachable write handler must NEVER echo request input into a `data`
 * string, `data.upid` or `data.tasks[].upid`: a client could otherwise journal
 * a UPID of its choosing and read another tenant's task through it.
 */
function singleUpid(data: any): string | null {
  if (isUpid(data)) return data
  return isUpid(data?.upid) ? data.upid : null
}

async function responseUpids(res: Response): Promise<{ upid: string | null; upids?: string[] }> {
  if (!(res.headers.get("content-type") || "").includes("application/json")) return { upid: null }
  try {
    const data = (await res.clone().json())?.data
    const upid = singleUpid(data)
    if (!Array.isArray(data?.tasks)) return { upid }
    return { upid, upids: data.tasks.map((task: { upid?: unknown }) => task?.upid).filter(isUpid) }
  } catch {
    return { upid: null }
  }
}

/**
 * One apitoken.write line for every token write that reached its handler
 * (spec 4.3), on top of the handlers' own business audits. Never throws and
 * never alters the response: a failing journal is logged, the answer leaves.
 */
export async function auditTokenWrite(
  entry: AllowlistEntry,
  principal: Principal,
  req: Request,
  res: Response,
): Promise<void> {
  if (!isWriteEntry(entry)) return
  try {
    const { audit } = await import("@/lib/audit")
    const hdrs = await headers()
    await audit({
      action: "apitoken.write",
      category: "api_tokens",
      resourceType: "api_token",
      resourceId: principal.tokenId,
      apiTokenId: principal.tokenId,
      status: res.ok ? "success" : "failure",
      details: {
        entry: entry.id,
        method: req.method,
        path: hdrs.get("x-pxc-path") || new URL(req.url).pathname,
        httpStatus: res.status,
        ...(await responseUpids(res)),
      },
    })
  } catch (e) {
    console.error("[api-tokens] write audit failed:", (e as Error)?.message ?? e)
  }
}

// Journals every rejection at the route boundary (D13): a successful call is
// NOT logged (last_used_* already carries that), but a refusal is, with the
// token prefix only (never the secret) in details. Reads the Authorization
// header via headers() (next/headers), the same source getPrincipal itself
// and the guard's entry-pin check already use, rather than a `req` param.
export async function auditTokenDenied(
  rejection?: PrincipalRejection,
  context: { tokenId?: string; entryId?: string } = {},
): Promise<void> {
  try {
    const { audit } = await import("@/lib/audit")
    const hdrs = await headers()
    const authorization = hdrs.get("authorization") || ""
    const prefix = authorization.startsWith("Bearer ")
      ? extractTokenPrefix(authorization.slice("Bearer ".length))
      : null
    await audit({
      action: "apitoken.denied",
      category: "api_tokens",
      status: "failure",
      apiTokenId: context.tokenId ?? rejection?.tokenId,
      tenantId: rejection?.tenantId,
      details: {
        status: rejection?.status ?? 401,
        reason: (rejection?.body as Record<string, unknown> | undefined)?.error ?? "invalid",
        entry: context.entryId,
        // Prefix ONLY, never the secret (spec section 10).
        tokenPrefix: prefix ?? undefined,
      },
    })
  } catch {
    // Auditing a denial must never mask the denial itself.
  }
}
