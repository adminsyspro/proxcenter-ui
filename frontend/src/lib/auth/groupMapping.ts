// src/lib/auth/groupMapping.ts
// Shared helper for the LDAP + OIDC config routes.
//
// Both routes upsert a `groupRoleMapping` JSONB column from the same
// frontend payload shape (a stringified JSON object). Factored out so
// each route's PUT handler stays a single function call, which keeps
// the new-code duplication metric inside the Sonar quality gate.

import { DEFAULT_TENANT_ID } from '@/lib/tenant/constants'

/**
 * Parse and normalise a group->role mapping payload from the LDAP/OIDC
 * config form. Accepts either a JSON string (current frontend pattern)
 * or an already-parsed object (forward-compat). Returns an empty object
 * on malformed input rather than throwing, so the upsert path stays
 * robust against a broken UI payload.
 *
 * Trims whitespace on group names so a copy-paste from AD or an IdP doc
 * that picked up a stray leading or trailing space does not silently
 * break the exact-match lookup at login time. Entries whose key is
 * empty after trim are dropped.
 */
// Keys that, written via bracket assignment on a normal object literal, would
// mutate the prototype chain instead of creating an own property. We harden
// twice: by initialising the result with `Object.create(null)` (no prototype
// to walk) and by skipping these names explicitly. Belt and suspenders so a
// future refactor that loses the null-proto trick still stays safe.
const PROTOTYPE_POLLUTION_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * Coerce an IdP groups claim into a clean string array. Accepts arrays of
 * mixed types from upstream and drops anything that trims to empty so the
 * downstream role-resolution loop doesn't waste a roundtrip on noise.
 * Non-array inputs (missing claim, single string, etc.) return [].
 */
export function extractGroupsFromClaim(claim: unknown): string[] {
  if (!Array.isArray(claim)) return []
  const out: string[] = []
  for (const raw of claim) {
    // Skip null / undefined before String() so we don't end up with the
    // literal "null" / "undefined" as a group name.
    if (raw == null) continue
    const g = String(raw).trim()
    if (g) out.push(g)
  }
  return out
}

/**
 * Read the raw groups claim from an OIDC profile and report BOTH the extracted
 * group list and whether the IdP actually sent an array (even an empty one).
 * The array flag is captured before extraction because extractGroupsFromClaim
 * collapses missing / non-array / empty all to []. The OIDC role re-sync uses it
 * to decide whether the group->role mapping is authoritative (issue #442): a
 * real array (even empty) is authoritative, a missing / non-array claim is not.
 */
export function readGroupsClaim(
  profile: Record<string, unknown>,
  claimKey: string | null | undefined,
): { groups: string[]; groupsClaimIsArray: boolean } {
  const raw = profile[claimKey || "groups"]
  return { groups: extractGroupsFromClaim(raw), groupsClaimIsArray: Array.isArray(raw) }
}

/**
 * Decide whether a user with the given groups is in any of the allowed
 * groups for an LDAP login. Accepts full DN strings on either side and
 * also matches by extracting the CN from a user-side DN so admins can
 * configure either "CN=ops,OU=..." or just "ops" and have the lookup
 * succeed. Trims whitespace on both sides; an empty allowed list always
 * returns false.
 */
export function isLdapGroupAllowed(
  userGroups: readonly string[] | undefined | null,
  allowedGroups: readonly string[] | undefined | null,
): boolean {
  if (!allowedGroups || allowedGroups.length === 0) return false
  const userList = userGroups ?? []
  return allowedGroups.some(rawAllowed => {
    const allowedGroup = String(rawAllowed).trim()
    if (!allowedGroup) return false
    return userList.some(rawUser => {
      const userGroup = String(rawUser).trim()
      if (!userGroup) return false
      if (userGroup === allowedGroup) return true
      const cnMatch = /^CN=([^,]+)/i.exec(userGroup)
      return cnMatch ? cnMatch[1].trim() === allowedGroup : false
    })
  })
}

// ---------------------------------------------------------------------------
// Roles an SSO config may hand out
// ---------------------------------------------------------------------------

/**
 * Role ids that grant wildcard, provider-level access. Same list as
 * PROTECTED_ROLE_IDS in lib/rbac (a test keeps the two in step); repeated here
 * because lib/rbac pulls Prisma in and this module must stay client-safe.
 */
export const PROTECTED_SSO_ROLE_IDS: readonly string[] = ["role_super_admin", "role_provider_admin"]

/**
 * Normalise a role value from the SSO forms into a `role_`-prefixed id. The
 * OIDC default role is stored bare ("viewer"), the LDAP one prefixed
 * ("role_viewer"), and the group mappings accept either, so a protected role
 * has to be recognised whichever way it was typed.
 */
export function normalizeRoleId(role: unknown): string {
  const value = role == null ? "" : String(role).trim()
  if (!value) return ""
  return value.startsWith("role_") ? value : `role_${value}`
}

/**
 * The protected role ids among `roles` (default role and mapping targets of
 * an SSO config), deduplicated, in first-seen order. An empty list means the
 * config hands out nothing a tenant admin could not grant themselves; any
 * entry means only a super admin may save it, since a mapped IdP group or the
 * default role would otherwise mint super admins at the next login.
 */
export function protectedRoleTargets(roles: readonly unknown[]): string[] {
  const out: string[] = []
  for (const role of roles) {
    const id = normalizeRoleId(role)
    if (PROTECTED_SSO_ROLE_IDS.includes(id) && !out.includes(id)) out.push(id)
  }
  return out
}

export function normalizeGroupRoleMapping(input: unknown): Record<string, string> {
  let raw: Record<string, string> = {}
  if (typeof input === 'string') {
    try {
      raw = JSON.parse(input || '{}')
    } catch {
      raw = {}
    }
  } else if (input && typeof input === 'object') {
    raw = input as Record<string, string>
  }

  const cleaned: Record<string, string> = Object.create(null)
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k).trim()
    if (!key || PROTOTYPE_POLLUTION_KEYS.has(key)) continue
    cleaned[key] = v
  }
  return cleaned
}

// ---------------------------------------------------------------------------
// Ordered mapping (both providers)
// ---------------------------------------------------------------------------
//
// The mapping is a LIST, never an object. A `{ group: role }` object stored in
// a jsonb column comes back with its keys re-sorted (by length, then bytewise),
// so the row order an admin types in the SSO form could not survive a single
// save (issue #992). That order is what decides which role a user in several
// mapped groups ends up with, so it has to be durable.

/** How several matching rows combine for one user. */
export type MappingStrategy = "first_match" | "cumulative"

export const MAPPING_STRATEGIES: readonly MappingStrategy[] = ["first_match", "cumulative"]

/** Anything unknown (including a null column on an old row) means first match. */
export function normalizeMappingStrategy(input: unknown): MappingStrategy {
  const value = typeof input === "string" ? input.trim() : ""
  return (MAPPING_STRATEGIES as readonly string[]).includes(value)
    ? (value as MappingStrategy)
    : "first_match"
}

// ---------------------------------------------------------------------------
// Scoped and pattern rows (both providers, roadmap#59)
// ---------------------------------------------------------------------------
//
// A row may carry a scope of its own, so one generic role serves many groups,
// and may match groups by pattern: one `*` in the group, reusable in a tag or
// pool target. `vm-*` with the tag `*` gives a member of vm-web01 the role on
// the tag web01, one row covering every such group.

/**
 * Scopes a row may carry. No "vm": its id names the node, so the grant would
 * die with the first migration. A tag or a pool follows the guest.
 */
export const MAPPING_SCOPE_TYPES = ["tag", "pool", "node", "connection"] as const
export type MappingScopeType = (typeof MAPPING_SCOPE_TYPES)[number]

const WILDCARD = "*"

/** Scopes named freely, hence the ones a `*` can fill and any tenant can use. */
export const FREE_TEXT_SCOPES: readonly MappingScopeType[] = ["tag", "pool"]

/** What a row carries besides its group and its role, on the wire and at rest. */
export type MappingRowExtras = {
  /**
   * The `*` of the group is a wildcard. A flag rather than a reading of the
   * name: a row saved before patterns existed must not start matching.
   */
  pattern?: true
  /** Absent = the role's own scope. */
  scope?: MappingScopeType
  target?: string
}

/** One row of the LDAP mapping form. */
export type GroupRoleEntry = { group: string; role: string } & MappingRowExtras

type RowUnderCheck = { group: string; role: string; pattern: boolean; scope: string; target: string; tenantId: string; vdcId: string | null }

const wildcards = (value: string): number => value.split(WILDCARD).length - 1

/** Why a complete row cannot be saved, null when it can. */
function mappingRowError(row: RowUnderCheck): string | null {
  const label = `Group mapping row "${row.group}"`
  if (row.pattern && wildcards(row.group) !== 1) return `${label}: a pattern takes exactly one *`
  if (!row.scope) return row.target ? `${label}: a target needs a scope` : null

  const scope = MAPPING_SCOPE_TYPES.find(type => type === row.scope)
  if (!scope) return `${label}: unknown scope ${row.scope}`
  if (!row.target) return `${label}: the ${scope} scope needs a target`
  if (PROTECTED_SSO_ROLE_IDS.includes(normalizeRoleId(row.role))) return `${label}: ${normalizeRoleId(row.role)} ignores scopes and cannot be given one`
  if (row.vdcId) return `${label}: a vDC is already a scope`
  if (row.tenantId === ALL_PUBLISHED_TENANTS) return `${label}: a scope needs a single tenant`

  const freeText = FREE_TEXT_SCOPES.includes(scope)
  if (!freeText && row.tenantId !== DEFAULT_TENANT_ID) return `${label}: the ${scope} scope only exists in the provider tenant`
  if (wildcards(row.target) > 0 && !(freeText && row.pattern && wildcards(row.target) === 1)) {
    return `${label}: * in a target needs a tag or pool scope and a pattern in the group`
  }
  return null
}

/** The rows of a list payload, or of its JSON string; anything else has none. */
function rawMappingRows(input: unknown): Record<string, unknown>[] {
  let raw: unknown = input
  if (typeof input === "string") {
    try {
      raw = JSON.parse(input || "[]")
    } catch {
      return []
    }
  }
  if (!Array.isArray(raw)) return []
  return raw.filter(item => item && typeof item === "object" && !Array.isArray(item))
}

function rowUnderCheck(entry: Record<string, unknown>): RowUnderCheck {
  return {
    group: trimmed(entry.group),
    role: trimmed(entry.role),
    pattern: entry.pattern === true,
    scope: trimmed(entry.scope),
    target: trimmed(entry.target),
    tenantId: trimmed(entry.tenant ?? entry.tenantId) || DEFAULT_TENANT_ID,
    vdcId: trimmed(entry.vdc ?? entry.vdcId) || null,
  }
}

/** A row without a group or a role is unfinished: dropped, never an error. */
const isFinished = (row: RowUnderCheck): boolean => !!row.group && !PROTOTYPE_POLLUTION_KEYS.has(row.group) && !!row.role

/** The first reason a payload cannot be saved, for the config routes. */
export function groupMappingError(input: unknown): string | null {
  for (const entry of rawMappingRows(input)) {
    const row = rowUnderCheck(entry)
    const error = isFinished(row) ? mappingRowError(row) : null
    if (error) return error
  }
  return null
}

/**
 * The finished, valid rows. An invalid one is dropped whole: read without its
 * scope, it would grant the role everywhere.
 */
function validMappingRows(input: unknown): RowUnderCheck[] {
  return rawMappingRows(input).map(rowUnderCheck).filter(row => isFinished(row) && mappingRowError(row) === null)
}

function rowExtras(row: RowUnderCheck): MappingRowExtras {
  return {
    ...(row.pattern ? { pattern: true as const } : {}),
    ...(row.scope ? { scope: row.scope as MappingScopeType, target: row.target } : {}),
  }
}

/** The extras of a parsed row, for the payloads sent back to the forms. */
export function pickRowExtras({ pattern, scope, target }: MappingRowExtras): MappingRowExtras {
  return { ...(pattern ? { pattern } : {}), ...(scope ? { scope, target } : {}) }
}

/**
 * The names a user's groups go by. An LDAP group is known by its DN and by its
 * CN, so a row may be written either way.
 */
export function claimedGroupNames(groups: readonly unknown[] | null | undefined, opts: { ldap: boolean }): Set<string> {
  const names = new Set<string>()
  for (const raw of groups ?? []) {
    const group = typeof raw === "string" ? raw.trim() : ""
    if (!group) continue
    names.add(group)
    const cn = opts.ldap ? /^CN=([^,]+)/i.exec(group)?.[1].trim() : ""
    if (cn) names.add(cn)
  }
  return names
}

/**
 * What the `*` of a pattern stands for in a name, null when it does not match.
 * Case is ignored, as directories do. Neither `,` nor `=` is captured: a `*`
 * stays inside one component of a DN.
 */
function captureWildcard(pattern: string, name: string): string | null {
  const [head, tail] = pattern.split(WILDCARD)
  const end = name.length - tail.length
  if (end <= head.length) return null
  if (name.slice(0, head.length).toLowerCase() !== head.toLowerCase()) return null
  if (name.slice(end).toLowerCase() !== tail.toLowerCase()) return null
  const captured = name.slice(head.length, end).trim()
  return captured && !/[,=]/.test(captured) ? captured : null
}

/** One grant a matching row gives, and the group that earned it. */
export type RowMatch = { group: string; scope?: MappingScopeType; target?: string }

/** The scope and target of a match, absent on a row that follows its role. */
function matchScope(scope: MappingScopeType | undefined, target: string | undefined): Pick<RowMatch, "scope" | "target"> {
  return scope ? { scope, target } : {}
}

/** Every grant a row gives for these group names; empty when it does not match. */
export function matchMappingRow(row: { group: string } & MappingRowExtras, names: ReadonlySet<string>): RowMatch[] {
  if (!row.pattern) {
    return names.has(row.group) ? [{ group: row.group, ...matchScope(row.scope, row.target) }] : []
  }
  const matches = new Map<string, RowMatch>()
  for (const name of names) {
    const captured = captureWildcard(row.group, name)
    if (captured === null) continue
    // PVE stores tags in lower case, directories write groups in any case.
    const filled = row.scope === "tag" ? captured.toLowerCase() : captured
    const target = row.target?.split(WILDCARD).join(filled)
    const key = target ?? ""
    if (!matches.has(key)) matches.set(key, { group: name, ...matchScope(row.scope, target) })
  }
  return [...matches.values()]
}

/**
 * Walk the rows from the top down and collect what the user's groups grant.
 * `first_match` keeps the first matching row of each place (a tenant, or one
 * vDC of it), with every target a pattern gives it. `cumulative` keeps them all.
 */
export function resolveMappingRows<R extends { group: string; role: string } & MappingRowExtras>(
  rows: readonly R[],
  names: ReadonlySet<string>,
  opts: { cumulative: boolean; placeOf: (row: R) => string },
): Array<{ row: R; match: RowMatch }> {
  const out: Array<{ row: R; match: RowMatch }> = []
  const taken = new Set<string>()
  const seen = new Set<string>()
  for (const row of rows) {
    const matches = matchMappingRow(row, names)
    if (matches.length === 0) continue
    const place = opts.placeOf(row)
    if (!opts.cumulative && taken.has(place)) continue
    taken.add(place)
    for (const match of matches) {
      const key = [place, normalizeRoleId(row.role), match.scope ?? "", match.target ?? ""].join("\u0000")
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ row, match })
    }
  }
  return out
}

/**
 * Parse an LDAP group->role payload into an ordered entry list. Accepts the
 * list form, the legacy flat object, or a JSON string of either (the config
 * form posts a string). Order is preserved for the list form; a legacy object
 * is read in whatever order jsonb hands its keys back, which is the best that
 * can be done for a mapping whose order was never stored.
 */
export function normalizeGroupRoleEntries(input: unknown): GroupRoleEntry[] {
  const legacy = legacyFlatMapping(input)
  if (legacy) return legacy
  // LDAP rows name no tenant: whatever a payload says there is not read.
  return validMappingRows(withoutPlace(input)).map(row => ({ group: row.group, role: row.role, ...rowExtras(row) }))
}

/** The entries of a flat `{ group: role }` object or of its JSON string, null for any other payload. */
function legacyFlatMapping(input: unknown): GroupRoleEntry[] | null {
  let raw: unknown = input
  if (typeof input === "string") {
    try {
      raw = JSON.parse(input || "[]")
    } catch {
      return null
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
  return Object.entries(normalizeGroupRoleMapping(raw))
    .map(([group, role]) => ({ group, role: trimmed(role) }))
    .filter(entry => !!entry.role)
}

function withoutPlace(input: unknown): unknown[] {
  return rawMappingRows(input).map(({ group, role, pattern, scope, target }) => ({ group, role, pattern, scope, target }))
}

/**
 * Project an entry list back onto the flat `{ group: role }` shape. The topmost
 * entry of a repeated group wins, mirroring what the login path resolves.
 */
export function projectEntriesToRoleMapping(
  entries: readonly GroupRoleEntry[],
): Record<string, string> {
  const out: Record<string, string> = Object.create(null)
  for (const entry of entries) {
    if (PROTOTYPE_POLLUTION_KEYS.has(entry.group)) continue
    if (out[entry.group]) continue
    out[entry.group] = entry.role
  }
  return out
}

// ---------------------------------------------------------------------------
// Tenant / vDC aware mapping (OIDC only)
// ---------------------------------------------------------------------------
//
// The flat `{ group: role }` shape above can only ever describe one grant per
// group, in the provider tenant. An MSP mapping a group to a role inside a
// customer tenant (or inside one vDC of that tenant) needs several grants for
// the same group, so the OIDC side stores a LIST of entries in the very same
// `group_role_mapping` JSONB column:
//
//   [{ group: "ops-acme", tenant: "t_acme", vdc: "vdc_prod", role: "role_operator" }]
//
// `vdc` absent/empty means "the whole tenant". A config written before this
// feature is still a flat object, and reads back as one default-tenant,
// unscoped entry per key, so no data migration is required.

// The provider tenant id, single-sourced from lib/tenant/constants (that module
// is dependency-free, so importing it here keeps this helper client-safe).
export { DEFAULT_TENANT_ID }

/**
 * Tenant value of a mapping entry that targets every customer tenant its role
 * is published to (ui#1336). Only a catalogue role (service desk or tenant
 * audience) may use it; the login sync expands it.
 */
export const ALL_PUBLISHED_TENANTS = "*"

export type GroupGrant = {
  /** IdP group name, matched exactly (trimmed on both sides). */
  group: string
  tenantId: string
  /** null = the grant covers the whole tenant. */
  vdcId: string | null
  /** Role id or bare role name; normalised to a role_ id at resolution time. */
  role: string
} & MappingRowExtras

/** Trim an unknown into a string, treating null/undefined as empty. */
function trimmed(value: unknown): string {
  if (value == null) return ''
  return String(value).trim()
}

/** Answer to a save that requires a mapped group while the mapping is empty. */
export const REQUIRE_GROUP_NEEDS_MAPPING = "Requiring a mapped group needs at least one group mapping row"

/**
 * Parse a group->grant payload into a clean entry list. Accepts the new array
 * form, the legacy flat object, or a JSON string of either (the config form
 * posts a string). Malformed input yields an empty list rather than throwing,
 * so a broken payload can never take the login path down with it.
 *
 * Entries missing a group or a role are dropped: a half-filled UI row must not
 * silently become a grant.
 */
export function normalizeGroupGrantMapping(input: unknown): GroupGrant[] {
  // Legacy flat object: every key is a provider-tenant, unscoped grant.
  const legacy = legacyFlatMapping(input)
  if (legacy) return legacy.map(({ group, role }) => ({ group, tenantId: DEFAULT_TENANT_ID, vdcId: null, role }))
  // Both the wire names (tenant/vdc) and the internal ones are accepted.
  return validMappingRows(input).map(row => ({
    group: row.group,
    tenantId: row.tenantId,
    vdcId: row.vdcId,
    role: row.role,
    ...rowExtras(row),
  }))
}

/**
 * Project a grant list back onto the flat `{ group: role }` shape, keeping only
 * the unscoped provider-tenant entries that name one group (first one wins). This is what
 * the legacy `resolveOidcRole` path and the denormalised `users.role` display
 * column still read, so a mapping that only targets customer tenants simply
 * projects to an empty object and those callers fall back to the default role.
 */
export function projectGrantsToRoleMapping(grants: readonly GroupGrant[]): Record<string, string> {
  const out: Record<string, string> = Object.create(null)
  for (const grant of grants) {
    if (grant.tenantId !== DEFAULT_TENANT_ID || grant.vdcId || grant.scope || grant.pattern) continue
    if (PROTOTYPE_POLLUTION_KEYS.has(grant.group)) continue
    if (out[grant.group]) continue
    out[grant.group] = grant.role
  }
  return out
}
