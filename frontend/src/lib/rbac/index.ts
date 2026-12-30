// src/lib/rbac/index.ts
// RBAC helper functions for permission checking (Postgres / Prisma).
//
// All DB-touching helpers are async — they query Postgres via Prisma. The
// previous SQLite raw-SQL implementation was migrated in step 2.2 of the
// SQLite → Postgres sprint; cross-DB workarounds (PROTECTED_ROLE_ID_LIST_SQL,
// the SQLite-only isSuperAdminLocal in lib/tenant) were removed at the same
// time.

import { NextResponse } from "next/server"

import { SENSITIVE_NIC_PERMISSIONS } from './nicPermissions'
import { PROTECTED_ROLE_IDS, PROVIDER_ONLY_ROLE_IDS } from './roleIds'
import { isRoleAvailableInTenant } from './rolePublication'
import { K8S_CLUSTER_SCOPE, K8S_PROJECT_SCOPE } from './k8sScopes'

/**
 * Prisma `select` fragment carrying what isRoleAvailableInTenant reads, with
 * the publications pre-filtered to the one tenant being resolved.
 */
export const ROLE_AVAILABILITY_SELECT = (tenantId: string) => ({
  isSystem: true,
  tenantId: true,
  audience: true,
  publishAll: true,
  publications: { where: { tenantId }, select: { tenantId: true } },
})

import { prisma } from "@/lib/db/prisma"
import { getPrincipal, rejectionToResponse, type Principal } from "@/lib/auth/principal"
import { resolveVmMeta } from "@/lib/cache/vmMetaCache"
import { getTenantInventoriesFromCache } from "@/lib/cache/inventoryCache"
import { DEFAULT_TENANT_ID, getTenantConnectionIds } from "@/lib/tenant"
import {
  deriveRbacInfraScope,
  isConnectionVisible,
  mayHaveVisibleGuests,
  applyRbacInfraFilter,
  filterVisibleConnections,
  filterCandidateConnections,
  pruneEmptyConnections,
  isFlatRecordVisible,
  hasInfraGrant,
  hasStorageGrant,
  isStorageVisible,
  isNodeGranted,
  isWholeConnectionGranted,
  infraScopeKey,
  filterStorageDataForRbac,
  tokenInfraScope,
  emptyDenyInfraScope,
  type RbacInfraScope,
  type ScopePermissionFilter,
} from './infraScope'

export {
  isConnectionVisible,
  mayHaveVisibleGuests,
  applyRbacInfraFilter,
  filterVisibleConnections,
  filterCandidateConnections,
  pruneEmptyConnections,
  isFlatRecordVisible,
  hasInfraGrant,
  hasStorageGrant,
  isStorageVisible,
  isNodeGranted,
  isWholeConnectionGranted,
  infraScopeKey,
  filterStorageDataForRbac,
  type RbacInfraScope,
  type ScopePermissionFilter,
}

/**
 * Resource kinds a permission check can name. "storage" carries
 * `connectionId:storageId` (buildStorageResourceId, issue #921): a global or
 * connection grant covers it like any other resource of the cluster, a
 * `storage` scope covers exactly that pair, and node / vm / tag / pool grants
 * never reach it. "k8sCluster" carries a Kubernetes cluster id (or
 * `clusterId:...` for something inside it): a global grant or a `k8s_cluster`
 * scope on that cluster covers it, nothing else. "k8sTenant" is a Kubernetes
 * right over the whole tenant (settings, registries, provisioning): a global
 * grant only.
 */
export type RbacResourceType = "connection" | "node" | "vm" | "global" | "pbs" | "storage" | "k8sCluster" | "k8sTenant"

export interface PermissionCheck {
  userId: string
  permission: string
  resourceType?: RbacResourceType
  resourceId?: string
  resourceMeta?: { tags?: string[]; pool?: string }
  tenantId?: string
}

/**
 * Filter fragment matching grants whose expiry is either NULL or strictly
 * in the future. Equivalent to the SQLite `expires_at IS NULL OR expires_at > datetime('now')`.
 */
function activeGrantFilter() {
  return {
    OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
  }
}

/**
 * The user's full set of grants for a tenant, loaded in two Prisma queries
 * regardless of how many resources we need to check against. Replaces the
 * previous per-element `hasPermission` round trips that put `filterVmsBy*`
 * at O(N) DB calls — now O(1) per call, with the matching done in memory.
 *
 * `byScope` groups all grants by (scopeType, scopeTarget) so a single
 * (e.g.) "node:src:n1" entry carries every permission the user has at that
 * scope, regardless of whether it came from a role or a direct grant.
 */
type LoadedGrants = {
  superAdmin: boolean
  byScope: Array<{
    scopeType: string
    scopeTarget: string | null
    permissions: Set<string>
  }>
}

/**
 * Sentinel `scopeType` on an assignment meaning "follow the role's default
 * scope". It is never stored on a role's `defaultScopes` and is expanded away
 * before any `scopeMatches` call, so the matcher only ever sees real scopes.
 */
export const INHERIT_SCOPE = "inherit"

type ScopeEntry = { scopeType: string; scopeTarget: string | null }

/**
 * Resolve an assignment's effective scopes (issue #383). An assignment whose
 * scopeType is "inherit" follows the role's `defaultScopes`, or `global` when
 * the role has none. Any explicit scope overrides the role default for that
 * single assignment. Pure, no DB. Malformed default entries (missing or blank
 * scopeType) are dropped so a bad role row can never silently widen access.
 */
export function resolveEffectiveScopes(
  scopeType: string,
  scopeTarget: string | null,
  roleDefaultScopes: ScopeEntry[] | null | undefined,
): ScopeEntry[] {
  if (scopeType !== INHERIT_SCOPE) {
    return [{ scopeType, scopeTarget: scopeTarget ?? null }]
  }
  const defaults = (Array.isArray(roleDefaultScopes) ? roleDefaultScopes : [])
    .filter(
      (s): s is ScopeEntry =>
        !!s && typeof s.scopeType === "string" && s.scopeType.length > 0,
    )
    .map(s => ({ scopeType: s.scopeType, scopeTarget: s.scopeTarget ?? null }))
  return defaults.length ? defaults : [{ scopeType: "global", scopeTarget: null }]
}

async function loadUserGrants(userId: string, tenantId: string): Promise<LoadedGrants> {
  // Super admins short-circuit: the role grants global, cross-tenant access
  // and we never need to enumerate scopes for them.
  if (await isUserSuperAdmin(userId)) {
    return { superAdmin: true, byScope: [] }
  }

  // One round trip for role-derived grants (with the role's permissions
  // joined in), one for direct grants. Both are tenant-scoped + active.
  const [roleGrants, directGrants] = await Promise.all([
    prisma.rbacUserRole.findMany({
      where: { userId, tenantId, ...activeGrantFilter() },
      select: {
        scopeType: true,
        scopeTarget: true,
        role: {
          select: {
            defaultScopes: true,
            permissions: { select: { permission: { select: { name: true } } } },
            ...ROLE_AVAILABILITY_SELECT(tenantId),
          },
        },
      },
    }),
    prisma.rbacUserPermission.findMany({
      where: { userId, tenantId, ...activeGrantFilter() },
      select: {
        scopeType: true,
        scopeTarget: true,
        permission: { select: { name: true } },
      },
    }),
  ])

  // Group every grant by its (scopeType, scopeTarget) key. A null target
  // (typical for global / tenant-wide scopes) is folded into the same key
  // namespace using the empty string sentinel.
  const map = new Map<string, { scopeType: string; scopeTarget: string | null; permissions: Set<string> }>()
  const keyOf = (st: string, tgt: string | null) => `${st}:${tgt ?? ""}`
  const upsert = (scopeType: string, scopeTarget: string | null) => {
    const k = keyOf(scopeType, scopeTarget)
    let entry = map.get(k)
    if (!entry) {
      entry = { scopeType, scopeTarget, permissions: new Set<string>() }
      map.set(k, entry)
    }
    return entry
  }

  for (const r of roleGrants) {
    // A row whose role is not (or no longer) published to this tenant grants
    // nothing (ui#1336): unpublishing takes effect at the next request.
    if (!isRoleAvailableInTenant(r.role, tenantId)) continue
    // "inherit" assignments expand into the role's default scopes (issue #383);
    // every other scope passes through unchanged. The role's permissions are
    // attached to each resolved scope entry.
    const effective = resolveEffectiveScopes(
      r.scopeType,
      r.scopeTarget,
      r.role.defaultScopes as ScopeEntry[] | null,
    )
    for (const s of effective) {
      const entry = upsert(s.scopeType, s.scopeTarget)
      for (const rp of r.role.permissions) {
        entry.permissions.add(rp.permission.name)
      }
    }
  }
  for (const d of directGrants) {
    upsert(d.scopeType, d.scopeTarget).permissions.add(d.permission.name)
  }

  for (const entry of map.values()) confineKubernetes(entry)
  return { superAdmin: false, byScope: Array.from(map.values()) }
}

export { K8S_CLUSTER_SCOPE, K8S_PROJECT_SCOPE }

const isKubernetesScope = (scopeType: string) => scopeType === K8S_CLUSTER_SCOPE || scopeType === K8S_PROJECT_SCOPE

const isKubernetesPermission = (name: string) => name.startsWith("k8s.")

/**
 * Kubernetes rights live on three scopes only: global, a cluster
 * (`k8s_cluster`) and a project (`k8s_project`). A Kubernetes scope carries nothing but Kubernetes rights, and
 * a Proxmox scope (connection, node, guest, tag, pool, storage) carries none:
 * a role with k8s.manage scoped to a node never opens a cluster, and a role
 * with vm.* scoped to a cluster never opens a guest. Applied where grants are
 * loaded, so every check and every perimeter reads the same thing.
 */
export function confineKubernetes(entry: { scopeType: string; permissions: Set<string> }): void {
  for (const name of [...entry.permissions]) {
    if (!kubernetesScopeAllows(entry.scopeType, name)) entry.permissions.delete(name)
  }
}

/** Whether a grant on `scopeType` may carry `permission` (see confineKubernetes). */
export function kubernetesScopeAllows(scopeType: string, permission: string): boolean {
  return scopeType === "global" || isKubernetesPermission(permission) === isKubernetesScope(scopeType)
}

/**
 * Whether `grantedSet` satisfies `requested`, including the permission
 * hierarchy: holding a parent right (e.g. `vm.config`) implies ordinary children
 * (`vm.config.media`, `vm.config.nic.link`, …), excluding explicit MAC/VLAN grants. The walk is O(depth),
 * which is at most 2-3 for the deepest permission (`vm.config.nic.link`).
 */
export function grantsPermission(grantedSet: Set<string>, requested: string): boolean {
  if (grantedSet.has(requested)) return true
  if ((SENSITIVE_NIC_PERMISSIONS as readonly string[]).includes(requested)) return false
  const parts = requested.split('.')
  for (let i = parts.length - 1; i >= 2; i--) {
    if (grantedSet.has(parts.slice(0, i).join('.'))) return true
  }
  return false
}

/**
 * Permissions that are inherently tenant/platform-wide: managing users, roles,
 * settings, tenants, API tokens, audit and compliance. A resource-less check of
 * one of these is an administrative verdict over the WHOLE tenant, so it must be
 * satisfied only by a `global` grant — never by a narrow node/vm/pool/tag/
 * storage grant. Without this, `scopeMatches` returns true for ANY scope when no
 * resource is named (the "no resource filter → include all" branch), so a role
 * scoped to a single node or vDC pool (the exact shape the SSO group mapping
 * produces) would pass `admin.users` / `admin.rbac` / `admin.settings` and take
 * over the whole tenant, or every tenant from the provider view.
 */
const GLOBAL_SCOPE_PERMISSIONS: ReadonlySet<string> = new Set([
  "admin.users",
  "admin.rbac",
  "admin.settings",
  "admin.audit",
  "admin.compliance",
  "admin.tenants",
  "admin.apitokens",
  "admin.identity",
])

/**
 * Whether a resource-less check of `permission` needs a `global` grant: the
 * tenant-wide admin permissions above and their read-only children
 * (`admin.users.view`, ...), which are no less tenant-wide for being reads.
 */
export function isGlobalScopePermission(permission: string): boolean {
  if (GLOBAL_SCOPE_PERMISSIONS.has(permission)) return true
  const parent = permission.split(".").slice(0, 2).join(".")
  return parent !== permission && GLOBAL_SCOPE_PERMISSIONS.has(parent)
}

/**
 * Sync predicate over preloaded grants. Equivalent to one `hasPermission`
 * check but with zero DB calls — meant to be invoked in a tight loop after
 * a single `loadUserGrants` call.
 */
export function checkGrants(
  grants: LoadedGrants,
  permission: string,
  resourceType?: string,
  resourceId?: string,
  resourceMeta?: { tags?: string[]; pool?: string },
): boolean {
  if (grants.superAdmin) return true
  // A resource-less check of a tenant-wide admin permission demands a global
  // grant: a narrow scope must never stand in for "across the whole tenant".
  const requireGlobalGrant =
    !resourceType && !resourceId && isGlobalScopePermission(permission)
  for (const g of grants.byScope) {
    if (!grantsPermission(g.permissions, permission)) continue
    if (requireGlobalGrant) {
      if (g.scopeType === "global") return true
      continue
    }
    if (scopeMatches(g.scopeType, g.scopeTarget, resourceType, resourceId, resourceMeta)) {
      return true
    }
  }
  return false
}

/**
 * Check if a user has role_super_admin on ANY tenant.
 * role_super_admin is a global, cross-tenant privilege: a single assignment
 * (typically on the provider tenant) grants full access to all tenants.
 */
export async function isUserSuperAdmin(userId: string, db: Pick<typeof prisma, 'rbacUserRole'> = prisma): Promise<boolean> {
  // Prisma drops an undefined filter: without this, no user id would match any super admin.
  if (!userId) return false

  const row = await db.rbacUserRole.findFirst({
    where: { userId, roleId: "role_super_admin", ...activeGrantFilter() },
    select: { id: true },
  })
  return !!row
}

export { PROTECTED_ROLE_IDS, PROVIDER_ONLY_ROLE_IDS }

/**
 * Check if a user holds any protected role (super_admin or provider_admin).
 * Use this (instead of isUserSuperAdmin) when deciding UI visibility of admin
 * accounts — a provider_admin has equivalent blast radius and deserves the
 * same hiding from tenant operators.
 */
export async function isUserProtected(userId: string, db: Pick<typeof prisma, 'rbacUserRole'> = prisma): Promise<boolean> {
  const row = await db.rbacUserRole.findFirst({
    where: {
      userId,
      roleId: { in: [...PROTECTED_ROLE_IDS] },
      ...activeGrantFilter(),
    },
    select: { id: true },
  })
  return !!row
}

/**
 * Check if a user has a specific permission
 * @param check - The permission check parameters
 * @returns true if the user has the permission, false otherwise
 */
export async function hasPermission(check: PermissionCheck): Promise<boolean> {
  const { userId, permission, resourceType, resourceId, resourceMeta, tenantId } = check
  const tid = tenantId || DEFAULT_TENANT_ID
  const grants = await loadUserGrants(userId, tid)
  return checkGrants(grants, permission, resourceType, resourceId, resourceMeta)
}

/**
 * Shared prologue of the principal-aware helpers. A token principal short-
 * circuits into its flat scope permissions + connection perimeter (NEVER a
 * DB grant load: a token has no user row, loading grants would silently
 * return an empty set). Anything else resolves to the legacy userId path.
 */
function asTokenPrincipal(principalOrUserId: string | Principal): Principal | null {
  if (typeof principalOrUserId !== "string" && principalOrUserId.kind === "token") {
    return principalOrUserId
  }
  return null
}

function toUserId(principalOrUserId: string | Principal): string {
  return typeof principalOrUserId === "string"
    ? principalOrUserId
    : (principalOrUserId.userId as string)
}

/**
 * The tenant to load grants against (hard gate 2, Task 18). An explicit
 * `tenantId` argument always wins (existing behaviour for every plain-userId
 * caller, unchanged). When it is omitted, fall back to the tenant CARRIED BY
 * THE PRINCIPAL ITSELF rather than straight to `DEFAULT_TENANT_ID`: a
 * Principal already knows its own tenant, and defaulting past it would
 * silently evaluate every MSP user's grants against the provider tenant the
 * moment a caller passes a Principal without also repeating its tenantId.
 */
function resolveGrantTenantId(principalOrUserId: string | Principal, tenantId?: string): string {
  const principalTenantId = typeof principalOrUserId === "string" ? undefined : principalOrUserId.tenantId
  return tenantId || principalTenantId || DEFAULT_TENANT_ID
}

/**
 * Get all effective permissions for a user (or the flat scope set of a token)
 */
export async function getEffectivePermissions(
  principalOrUserId: string | Principal,
  resourceType?: string,
  resourceId?: string,
  tenantId?: string,
): Promise<string[]> {
  const token = asTokenPrincipal(principalOrUserId)
  if (token) {
    return Array.from(token.permissions ?? [])
  }
  const userId = toUserId(principalOrUserId)
  const tid = resolveGrantTenantId(principalOrUserId, tenantId)
  const grants = await loadUserGrants(userId, tid)

  // Super admins implicitly hold every defined permission. Return the full
  // catalogue rather than a hardcoded list so newly added permissions are
  // picked up automatically.
  if (grants.superAdmin) {
    const allPerms = await prisma.rbacPermission.findMany({ select: { name: true } })
    return allPerms.map(p => p.name)
  }

  const permissions = new Set<string>()
  for (const g of grants.byScope) {
    if (!scopeMatches(g.scopeType, g.scopeTarget, resourceType, resourceId)) continue
    for (const p of g.permissions) permissions.add(p)
  }
  return Array.from(permissions)
}

/** The Kubernetes clusters a caller holds a permission on: every one, or these. */
export type KubernetesClusterPerimeter = { all: true; clusters?: undefined } | { all: false; clusters: Set<string> }

/**
 * The clusters on which the caller holds `permission`: all of the tenant's for
 * a super admin, a global grant or an API token (its scopes are tenant-wide),
 * else the targets of its `k8s_cluster` grants. With `projects`, also the
 * clusters of its `k8s_project` grants: only for a list that names clusters,
 * never for one that reads across a whole cluster (fleet views, alerts).
 */
export async function kubernetesClusterPerimeter(
  principalOrUserId: string | Principal,
  permission: string,
  tenantId?: string,
  opts: { projects?: boolean } = {},
): Promise<KubernetesClusterPerimeter> {
  const token = asTokenPrincipal(principalOrUserId)
  if (token) {
    return grantsPermission(new Set(token.permissions ?? []), permission) ? { all: true } : { all: false, clusters: new Set() }
  }
  const grantTenantId = resolveGrantTenantId(principalOrUserId, tenantId)
  const grants = await loadUserGrants(toUserId(principalOrUserId), grantTenantId)
  if (grants.superAdmin) return { all: true }
  const clusters = new Set<string>()
  const projectIds: string[] = []
  for (const g of grants.byScope) {
    if (!grantsPermission(g.permissions, permission)) continue
    if (g.scopeType === "global") return { all: true }
    if (g.scopeType === K8S_CLUSTER_SCOPE && g.scopeTarget) clusters.add(g.scopeTarget)
    if (opts.projects && g.scopeType === K8S_PROJECT_SCOPE && g.scopeTarget) projectIds.push(g.scopeTarget)
  }
  if (projectIds.length > 0) {
    const projects = await prisma.kubernetesProject.findMany({
      where: { id: { in: projectIds }, tenantId: grantTenantId },
      select: { clusterId: true },
    })
    for (const p of projects) clusters.add(p.clusterId)
  }
  return { all: false, clusters }
}

/**
 * The namespaces of one cluster a caller holds `permission` in: every one for
 * a super admin, a global grant, an API token or a grant on the whole cluster
 * (`k8s_cluster`); else the namespaces of the projects of that cluster its
 * `k8s_project` grants name, which may be none. `projects` names those
 * projects, the explorer shows them.
 */
export type KubernetesNamespaceScope =
  | { all: true; namespaces?: undefined; projects?: undefined }
  | { all: false; namespaces: Set<string>; projects: { id: string; name: string }[] }

export async function kubernetesNamespaceScope(
  principalOrUserId: string | Principal,
  permission: string,
  clusterId: string,
  tenantId?: string,
): Promise<KubernetesNamespaceScope> {
  const token = asTokenPrincipal(principalOrUserId)
  if (token) {
    return grantsPermission(new Set(token.permissions ?? []), permission)
      ? { all: true }
      : { all: false, namespaces: new Set(), projects: [] }
  }
  const grantTenantId = resolveGrantTenantId(principalOrUserId, tenantId)
  const grants = await loadUserGrants(toUserId(principalOrUserId), grantTenantId)
  if (grants.superAdmin) return { all: true }
  const projectIds: string[] = []
  for (const g of grants.byScope) {
    if (!grantsPermission(g.permissions, permission)) continue
    if (g.scopeType === "global") return { all: true }
    if (g.scopeType === K8S_CLUSTER_SCOPE && g.scopeTarget === clusterId) return { all: true }
    if (g.scopeType === K8S_PROJECT_SCOPE && g.scopeTarget) projectIds.push(g.scopeTarget)
  }
  if (projectIds.length === 0) return { all: false, namespaces: new Set(), projects: [] }
  const projects = await prisma.kubernetesProject.findMany({
    where: { id: { in: projectIds }, tenantId: grantTenantId, clusterId },
    select: { id: true, name: true, namespaces: { select: { namespace: true } } },
    orderBy: { name: "asc" },
  })
  const namespaces = new Set<string>()
  for (const p of projects) for (const n of p.namespaces) namespaces.add(n.namespace)
  return { all: false, namespaces, projects: projects.map(p => ({ id: p.id, name: p.name })) }
}

/**
 * The two passes of checkPermission's session path, for a user named by id
 * rather than read from the request: a check made outside any browser request
 * (the rights behind an open console, roadmap#298). Pass 1 the standard
 * scopes, pass 2 the tag and pool scopes of a VM.
 */
export async function userHoldsPermission(
  userId: string,
  tenantId: string,
  permission: string,
  resourceType?: RbacResourceType,
  resourceId?: string,
): Promise<boolean> {
  if (await hasPermission({ userId, permission, resourceType, resourceId, tenantId })) return true
  if (resourceType !== "vm" || !resourceId || !(await hasTagOrPoolScopes(userId, tenantId))) return false
  const meta = resolveVmMeta(resourceId, tenantId)
  return !!meta && (await hasPermission({ userId, permission, resourceType, resourceId, resourceMeta: meta, tenantId }))
}

/**
 * Check if multiple permissions are granted
 */
export async function hasAllPermissions(
  userId: string,
  permissions: string[],
  resourceType?: string,
  resourceId?: string,
  tenantId?: string,
): Promise<boolean> {
  const tid = tenantId || DEFAULT_TENANT_ID
  const grants = await loadUserGrants(userId, tid)
  return permissions.every(p => checkGrants(grants, p, resourceType, resourceId))
}

/**
 * Check if at least one permission is granted
 */
export async function hasAnyPermission(
  userId: string,
  permissions: string[],
  resourceType?: string,
  resourceId?: string,
  tenantId?: string,
): Promise<boolean> {
  const tid = tenantId || DEFAULT_TENANT_ID
  const grants = await loadUserGrants(userId, tid)
  return permissions.some(p => checkGrants(grants, p, resourceType, resourceId))
}

/**
 * Get all resources a user can access with a specific permission
 */
export async function getAccessibleResources(
  userId: string,
  permission: string,
  tenantId?: string,
): Promise<{ scope_type: string; scope_target: string | null }[]> {
  const tid = tenantId || DEFAULT_TENANT_ID
  const grants = await loadUserGrants(userId, tid)

  if (grants.superAdmin) {
    return [{ scope_type: "global", scope_target: null }]
  }

  // Already deduped by (scopeType, scopeTarget) inside the loader; just keep
  // entries that grant the requested permission.
  return grants.byScope
    .filter(g => g.permissions.has(permission))
    .map(g => ({ scope_type: g.scopeType, scope_target: g.scopeTarget }))
}

// Helper function to check if a scope matches
function scopeMatches(
  scopeType: string,
  scopeTarget: string | null,
  resourceType?: string,
  resourceId?: string,
  resourceMeta?: { tags?: string[]; pool?: string }
): boolean {
  // Global scope matches everything
  if (scopeType === "global") {
    return true
  }

  // A Kubernetes right over the whole tenant: a global grant only.
  if (resourceType === "k8sTenant") return false
  // A Kubernetes cluster: only a scope on that cluster, never a Proxmox one.
  if (resourceType === "k8sCluster") {
    return scopeType === K8S_CLUSTER_SCOPE && !!scopeTarget && !!resourceId &&
      (resourceId === scopeTarget || resourceId.startsWith(scopeTarget + ":"))
  }

  // If no resource filter, include all scoped permissions
  if (!resourceType || !resourceId) {
    return true
  }

  switch (scopeType) {
    case "connection":
      // The connection itself, or a resource under it ("connId:..."): a bare
      // prefix would let connection "abc" open connection "abcd".
      return !!scopeTarget && (resourceId === scopeTarget || resourceId.startsWith(scopeTarget + ":"))

    case "node":
      // Node scope matches if the resource is on this node
      // scopeTarget format: "connectionId:nodeName"
      // resourceId format for VM: "connectionId:nodeName:type:vmid"
      // resourceId format for node: "connectionId:nodeName"
      // A storage id has the node id's shape ("connId:name"): a node grant
      // must never open a storage named like the node (issue #921).
      if (resourceType === "storage") return false
      if (scopeTarget) {
        // Check if resourceId starts with the node scope target
        // This handles both node resources and VM resources on that node
        return resourceId.startsWith(scopeTarget + ":") || resourceId === scopeTarget
      }


return false

    case "vm":
      // VM scope matches exactly, and never a storage (issue #921)
      return resourceType !== "storage" && resourceId === scopeTarget

    case "tag":
      if (!resourceMeta?.tags || !scopeTarget) return false
      return resourceMeta.tags.includes(scopeTarget)

    case "pool":
      if (!resourceMeta?.pool || !scopeTarget) return false
      return resourceMeta.pool === scopeTarget

    case "storage":
      // Exactly one storage of one connection (issue #921). The resource type
      // is checked too: a node named like a storage must not open it.
      return resourceType === "storage" && !!scopeTarget && resourceId === scopeTarget

    default:
      return false
  }
}

// Export permission constants
export const PERMISSIONS = {
  // VM
  VM_VIEW: "vm.view",
  VM_CONSOLE: "vm.console",
  VM_START: "vm.start",
  VM_STOP: "vm.stop",
  VM_RESTART: "vm.restart",
  VM_SUSPEND: "vm.suspend",
  VM_SNAPSHOT: "vm.snapshot",
  VM_BACKUP: "vm.backup",
  VM_CLONE: "vm.clone",
  VM_MIGRATE: "vm.migrate",
  VM_MOVE_VDC: "vm.move_vdc",
  VM_CONFIG: "vm.config",
  VM_CONFIG_MEDIA: "vm.config.media",
  VM_CONFIG_NIC_LINK: "vm.config.nic.link",
  VM_CONFIG_NIC: "vm.config.nic",
  VM_CONFIG_NIC_MAC: "vm.config.nic.mac",
  VM_CONFIG_NIC_VLAN: "vm.config.nic.vlan",
  VM_CONFIG_HARDWARE: "vm.config.hardware",
  VM_CONFIG_BOOT: "vm.config.boot",
  VM_NOTES_SECURE: "vm.notes.secure",
  VM_DELETE: "vm.delete",
  VM_CREATE: "vm.create",

  // Storage
  STORAGE_VIEW: "storage.view",
  STORAGE_CONTENT: "storage.content",
  STORAGE_UPLOAD: "storage.upload",
  STORAGE_DELETE: "storage.delete",

  // Node
  NODE_VIEW: "node.view",
  NODE_CONSOLE: "node.console",
  NODE_SERVICES: "node.services",
  NODE_NETWORK: "node.network",
  NODE_MANAGE: "node.manage",

  // Connection
  CONNECTION_VIEW: "connection.view",
  CONNECTION_MANAGE: "connection.manage",

  // Backup
  BACKUP_VIEW: "backup.view",
  BACKUP_RESTORE: "backup.restore",
  BACKUP_DELETE: "backup.delete",

  // Backup Jobs (scheduled backups)
  BACKUP_JOB_VIEW: "backup.job.view",
  BACKUP_JOB_CREATE: "backup.job.create",
  BACKUP_JOB_EDIT: "backup.job.edit",
  BACKUP_JOB_DELETE: "backup.job.delete",
  BACKUP_JOB_RUN: "backup.job.run",

  // Automation (DRS, etc.)
  AUTOMATION_VIEW: "automation.view",
  AUTOMATION_MANAGE: "automation.manage",
  AUTOMATION_EXECUTE: "automation.execute",

  // Operations
  EVENTS_VIEW: "events.view",
  ALERTS_VIEW: "alerts.view",
  ALERTS_MANAGE: "alerts.manage",
  TASKS_VIEW: "tasks.view",
  REPORTS_VIEW: "reports.view",
  REPORTS_MANAGE: "reports.manage",

  // Storage Admin
  STORAGE_ADMIN: "storage.admin",

  // Kubernetes
  K8S_VIEW: "k8s.view",
  K8S_MANAGE: "k8s.manage",
  K8S_PROVISION: "k8s.provision",
  // A shell and the files inside a pod's containers: as much as the imported credential can do there.
  K8S_EXEC: "k8s.exec",
  K8S_NAMESPACES: "k8s.namespaces",

  // Admin
  ADMIN_USERS: "admin.users",
  ADMIN_RBAC: "admin.rbac",
  ADMIN_SETTINGS: "admin.settings",
  // Read-only children of the admin rights (issue #1360): implied by their
  // parent, grantable on their own, and the only keys an API read scope maps.
  ADMIN_USERS_VIEW: "admin.users.view",
  ADMIN_RBAC_VIEW: "admin.rbac.view",
  ADMIN_SETTINGS_VIEW: "admin.settings.view",
  ADMIN_TENANTS_VIEW: "admin.tenants.view",
  // Child of admin.settings that the vdcs:write API scope maps (issue #1360):
  // the vDC lifecycle, GPU quota, storage policies and shared EVPN zones.
  ADMIN_SETTINGS_VDCS: "admin.settings.vdcs",
  ADMIN_AUDIT: "admin.audit",
  ADMIN_COMPLIANCE: "admin.compliance",
  ADMIN_TENANTS: "admin.tenants",
  ADMIN_APITOKENS: "admin.apitokens",
  // Read-only child of admin.apitokens and the provider's right on a customer
  // tenant's IdP connection, both mapped by the identity:* scopes (issue #1404).
  ADMIN_APITOKENS_VIEW: "admin.apitokens.view",
  ADMIN_SETTINGS_IDENTITY: "admin.settings.identity",
  // A tenant manages its own identity provider (issue #1289).
  ADMIN_IDENTITY: "admin.identity",

  // SDN / VNet
  // VDI (roadmap#285)
  VDI_MANAGE: "vdi.manage",

  SDN_VNET_VIEW: "sdn.vnet.view",
  SDN_VNET_CREATE: "sdn.vnet.create",
  SDN_VNET_EDIT: "sdn.vnet.edit",
  SDN_VNET_DELETE: "sdn.vnet.delete",
} as const

export type Permission = typeof PERMISSIONS[keyof typeof PERMISSIONS]

// ============================================================================
// API Route Helper Functions
// ============================================================================

/**
 * Build a VM resource ID from connection, node, type and vmid
 * Format: "connId:node:type:vmid"
 */
export function buildVmResourceId(connId: string, node: string, type: string, vmid: string): string {
  return `${connId}:${node}:${type}:${vmid}`
}

/**
 * Build a node resource ID from connection and node name
 * Format: "connId:nodeName"
 */
export function buildNodeResourceId(connId: string, nodeName: string): string {
  return `${connId}:${nodeName}`
}

/**
 * Build a storage resource ID from connection and storage name (issue #921).
 * Format: "connId:storageId", the same form a `storage` scope target carries.
 */
export function buildStorageResourceId(connId: string, storage: string): string {
  return `${connId}:${storage}`
}

/**
 * Get the current caller's RBAC context from the resolved principal
 * (session cookie or API token). Returns null if not authenticated.
 */
export async function getRBACContext(): Promise<{
  userId?: string
  isAdmin: boolean
  tenantId: string
  principal: Principal
} | null> {
  const result = await getPrincipal()
  if (!result.ok || !result.principal) return null
  const principal = result.principal
  if (principal.kind === "token") {
    // A token is NEVER super admin and never carries a synthetic userId.
    return { isAdmin: false, tenantId: principal.tenantId, principal }
  }
  return {
    userId: principal.userId,
    isAdmin: await isUserSuperAdmin(principal.userId as string),
    tenantId: principal.tenantId,
    principal,
  }
}

/**
 * Check if a user has any tag or pool scoped assignments (roles or direct permissions).
 * Used to decide whether to attempt the second pass in checkPermission().
 */
export async function hasTagOrPoolScopes(userId: string, tenantId?: string): Promise<boolean> {
  const tid = tenantId || DEFAULT_TENANT_ID
  const grants = await loadUserGrants(userId, tid)
  // Super admins don't carry tag/pool scopes — they short-circuit at the
  // top of every permission check, so the second-pass logic that uses this
  // helper has no work to do for them.
  if (grants.superAdmin) return false
  return grants.byScope.some(g => g.scopeType === "tag" || g.scopeType === "pool")
}

function resolveTokenConnectionId(
  resourceType?: RbacResourceType,
  resourceId?: string,
): string | null {
  if (!resourceType || !resourceId || resourceType === "global") return null
  // "connection" and "pbs" carry a RAW connection id; "node", "vm" and "storage"
  // carry prefixed ids (buildVmResourceId / buildNodeResourceId /
  // buildStorageResourceId) whose first segment
  // is the connection. NEVER inferred from the string shape (spec section 6).
  if (resourceType === "connection" || resourceType === "pbs") return resourceId
  return resourceId.split(":")[0] || null
}

async function checkTokenPermission(
  principal: Principal,
  permission: string,
  resourceType?: RbacResourceType,
  resourceId?: string,
): Promise<NextResponse | null> {
  const deny = () =>
    NextResponse.json({ error: `Permission denied: ${permission}` }, { status: 403 })
  if (!principal.permissions || !grantsPermission(principal.permissions, permission)) {
    return deny()
  }
  // Connection perimeter: only RESOURCE-BEARING checks are constrained.
  // Global and resource-less checks pass — aggregated routes rely on them
  // and filter downstream through the enumeration helpers instead. A
  // Kubernetes cluster is no connection: a token reaches its tenant's
  // clusters, the route having looked the cluster up in the tenant.
  if (!resourceType || resourceType === "global" || resourceType === "k8sCluster" || resourceType === "k8sTenant" || !resourceId) return null
  const confineToTenant = principal.tenantId !== DEFAULT_TENANT_ID
  if (!principal.connectionIds && !confineToTenant) return null
  const connId = resolveTokenConnectionId(resourceType, resourceId)
  // Fail CLOSED: a resource-bearing id whose connection cannot be resolved
  // (e.g. ":node1:qemu:100") is refused, never waved past the perimeter.
  if (!connId) return deny()
  if (principal.connectionIds && !principal.connectionIds.includes(connId)) {
    return deny()
  }
  // A non-provider token only ever reaches its own tenant's connections
  // (owned or vDC-bound), even with a null perimeter: a provider-pool
  // connection id named in a URL is not an invitation to another tenant.
  if (confineToTenant) {
    let tenantConnections: Set<string>
    try {
      tenantConnections = await getTenantConnectionIds()
    } catch (e) {
      // Fail closed without leaking the lookup error to the token client.
      console.error("[rbac] token tenant connection lookup failed, denying:", (e as Error)?.message ?? e)
      return NextResponse.json({ error: "Unable to verify token scope" }, { status: 503 })
    }
    if (!tenantConnections.has(connId)) return deny()
  }
  return null
}

/**
 * Whether the user holds `permission` across the WHOLE perimeter, not just on
 * some resource of it. Used to stop a token creator from granting a right they
 * only hold narrowly, and to re-check the creator on token writes.
 *
 * Deliberately not `hasPermission` without a resource: `scopeMatches` lets any
 * scoped grant through when no resource is named. Only `global` and
 * `connection` grants count here; node / vm / tag / pool / storage grants
 * never make a right broad. A null or empty perimeter needs a global grant;
 * a list needs every id covered by a global grant or that exact connection.
 */
export async function holdsBroadPermission(
  userId: string,
  tenantId: string,
  permission: string,
  connectionIds: string[] | null,
): Promise<boolean> {
  return holdsBroadly(await loadUserGrants(userId, tenantId), permission, connectionIds)
}

/** holdsBroadPermission for many permissions of a few users at once: the grants of each are read once. */
export function broadPermissionChecker(): typeof holdsBroadPermission {
  const loaded = new Map<string, ReturnType<typeof loadUserGrants>>()
  return async (userId, tenantId, permission, connectionIds) => {
    const key = JSON.stringify([userId, tenantId])
    const grants = loaded.get(key) ?? loadUserGrants(userId, tenantId)
    loaded.set(key, grants)
    return holdsBroadly(await grants, permission, connectionIds)
  }
}

function holdsBroadly(
  grants: Awaited<ReturnType<typeof loadUserGrants>>,
  permission: string,
  connectionIds: string[] | null,
): boolean {
  if (grants.superAdmin) return true
  const holding = grants.byScope.filter(g => grantsPermission(g.permissions, permission))
  if (holding.some(g => g.scopeType === "global")) return true
  // A tenant-wide admin right is never made broad by connection grants: a
  // token perimeter does not narrow a list of users, roles or tenants.
  if (isGlobalScopePermission(permission)) return false
  if (!connectionIds || connectionIds.length === 0) return false
  return connectionIds.every(id =>
    holding.some(g => g.scopeType === "connection" && g.scopeTarget === id),
  )
}

/**
 * A session that still has to enroll in 2FA holds no permission. The proxy
 * answers the same body before the route is reached; this is the same refusal
 * for a request that got to a route anyway (GHSA-hh9f-5mj2-8jfp), and for a
 * requirement set after the session cookie was issued.
 */
function enrollmentRequired(): NextResponse {
  return NextResponse.json(
    { error: "ENROLLMENT_REQUIRED", redirect: "/profile/2fa/enrollment" },
    { status: 403 }
  )
}

/**
 * Check if the current caller has a specific permission
 * Returns a 401/403 NextResponse if denied, or null if allowed
 *
 * The session path uses a two-pass approach:
 *   Pass 1: standard scopes (global, connection, node, vm)
 *   Pass 2: if VM resource + user has tag/pool scopes → resolve meta and retry
 */
export async function checkPermission(
  permission: string,
  resourceType?: RbacResourceType,
  resourceId?: string
): Promise<NextResponse | null> {
  const result = await getPrincipal()
  if (!result.ok) {
    return rejectionToResponse(result.rejection)
  }
  const principal = result.principal
  if (principal && principal.kind === "token") {
    // Layer 2 (defense in depth): flat scope permissions + connection
    // perimeter, no DB grants loaded for tokens.
    return await checkTokenPermission(principal, permission, resourceType, resourceId)
  }

  if (!principal?.userId) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  }
  if (principal.mustEnroll2fa) return enrollmentRequired()

  const userId = principal.userId
  const tenantId = principal.tenantId

  // Pass 1: standard scopes (global, connection, node, vm)
  if (await hasPermission({ userId, permission, resourceType, resourceId, tenantId })) {
    return null
  }

  // Pass 2: if VM resource + user has tag/pool scopes → resolve meta and retry
  if (resourceType === "vm" && resourceId && (await hasTagOrPoolScopes(userId, tenantId))) {
    const meta = resolveVmMeta(resourceId, tenantId)
    if (
      meta &&
      (await hasPermission({ userId, permission, resourceType, resourceId, resourceMeta: meta, tenantId }))
    ) {
      return null
    }
  }

  return NextResponse.json(
    { error: `Permission denied: ${permission}` },
    { status: 403 }
  )
}

/**
 * Check that the caller holds EVERY permission in `permissions`. One principal
 * resolution and one grant load regardless of the list length. Returns a 403
 * naming the first denied permission, or null when all pass.
 */
export async function checkPermissions(
  permissions: string[],
  resourceType?: RbacResourceType,
  resourceId?: string,
): Promise<NextResponse | null> {
  if (permissions.length === 0) return null
  if (permissions.length === 1) return checkPermission(permissions[0], resourceType, resourceId)

  const result = await getPrincipal()
  if (!result.ok) return rejectionToResponse(result.rejection)
  const principal = result.principal

  if (principal && principal.kind === "token") {
    for (const p of permissions) {
      const denied = await checkTokenPermission(principal, p, resourceType, resourceId)
      if (denied) return denied
    }
    return null
  }

  if (!principal?.userId) {
    return NextResponse.json({ error: "Not authenticated" }, { status: 401 })
  }
  if (principal.mustEnroll2fa) return enrollmentRequired()

  const userId = principal.userId
  const tenantId = principal.tenantId
  const grants = await loadUserGrants(userId, tenantId)

  for (const permission of permissions) {
    if (checkGrants(grants, permission, resourceType, resourceId)) continue
    if (resourceType === "vm" && resourceId && grants.byScope.some(g => g.scopeType === "tag" || g.scopeType === "pool")) {
      const meta = resolveVmMeta(resourceId, tenantId)
      if (meta && checkGrants(grants, permission, resourceType, resourceId, meta)) continue
    }
    return NextResponse.json({ error: `Permission denied: ${permission}` }, { status: 403 })
  }
  return null
}

/**
 * Check admin-only permission (for admin routes)
 * Returns a 401/403 NextResponse if denied, or null if allowed
 */
export async function requireAdmin(): Promise<NextResponse | null> {
  return checkPermission(PERMISSIONS.ADMIN_SETTINGS)
}

/**
 * Children implied by a parent permission. Used by `expandPermissionHierarchy`
 * to turn a set that contains `vm.config` into one that also contains every
 * `vm.config.*` sub-right, so the client-side `hasPermission('vm.config.media')`
 * returns true without the UI having to know the hierarchy itself.
 */
const PERMISSION_CHILDREN: Record<string, string[]> = {
  "vm.config": [
    "vm.config.media",
    "vm.config.nic.link",
    "vm.config.nic",
    "vm.config.hardware",
    "vm.config.boot",
  ],
  "vm.config.nic": ["vm.config.nic.link"],
}

export function expandPermissionHierarchy(perms: Set<string>): Set<string> {
  const expanded = new Set(perms)
  for (const [parent, children] of Object.entries(PERMISSION_CHILDREN)) {
    if (expanded.has(parent)) {
      for (const child of children) expanded.add(child)
    }
  }
  return expanded
}

/**
 * Tags as they arrive from PVE: a `;` or `,` separated string, or already an
 * array. Shared by filterVmsByPermission and loadGuestVisibilityCheck so both
 * match tag grants identically.
 */
function normalizeGuestTags(value: unknown): string[] {
  if (Array.isArray(value)) return value as string[]
  if (typeof value === "string") {
    return value
      .split(/[;,]/)
      .map(t => t.trim())
      .filter(Boolean)
  }
  return []
}

/**
 * Filter a list of VMs based on user permissions
 * Each VM should have: connId, node, type, vmid (or id in format "connId:type:node:vmid")
 */
export async function filterVmsByPermission<T extends { id?: string; connId?: string; node?: string; type?: string; vmid?: string }>(
  principalOrUserId: string | Principal,
  vms: T[],
  permission: string = PERMISSIONS.VM_VIEW,
  tenantId?: string,
): Promise<T[]> {
  const token = asTokenPrincipal(principalOrUserId)
  if (token) {
    if (!token.permissions?.has(permission)) return []
    if (!token.connectionIds) return vms
    const allowed = new Set(token.connectionIds)
    return vms.filter(vm => {
      const connId = vm.connId ?? (vm.id ? vm.id.split(":")[0] : undefined)
      return connId !== undefined && allowed.has(connId)
    })
  }
  const userId = toUserId(principalOrUserId)
  // Load every grant for this user/tenant in one shot, then filter the list
  // with a sync predicate. Was O(N) Prisma calls per filter; now O(1).
  const tid = resolveGrantTenantId(principalOrUserId, tenantId)
  const grants = await loadUserGrants(userId, tid)

  // Super admin or any global-scope grant for this permission → return as-is.
  if (grants.superAdmin) return vms
  if (grants.byScope.some(g => g.scopeType === "global" && g.permissions.has(permission))) {
    return vms
  }

  const result: T[] = []
  for (const vm of vms) {
    let resourceId: string
    if (vm.id && vm.id.includes(":")) {
      // Wire format coming from the inventory route is "connId:type:node:vmid"
      // (type and node swapped vs the canonical RBAC form). Reorder before
      // matching so node-scoped grants line up.
      const parts = vm.id.split(":")
      resourceId = `${parts[0]}:${parts[2]}:${parts[1]}:${parts[3]}`
    } else if (vm.connId && vm.node && vm.type && vm.vmid) {
      resourceId = buildVmResourceId(vm.connId, vm.node, vm.type, vm.vmid)
    } else {
      continue
    }

    // Tags/pool come from the VM payload itself — needed so tag/pool scopes
    // can match on the second pass inside scopeMatches.
    const vmAny = vm as any
    const tags = normalizeGuestTags(vmAny.tags)

    if (checkGrants(grants, permission, "vm", resourceId, { tags, pool: vmAny.pool || undefined })) {
      result.push(vm)
    }
  }
  return result
}

/**
 * Filter a list of nodes based on user permissions
 */
export async function filterNodesByPermission<T extends { connId: string; node: string }>(
  principalOrUserId: string | Principal,
  nodes: T[],
  permission: string = PERMISSIONS.NODE_VIEW,
  tenantId?: string,
): Promise<T[]> {
  const token = asTokenPrincipal(principalOrUserId)
  if (token) {
    if (!token.permissions?.has(permission)) return []
    if (!token.connectionIds) return nodes
    const allowed = new Set(token.connectionIds)
    return nodes.filter(node => allowed.has(node.connId))
  }
  const userId = toUserId(principalOrUserId)
  const tid = resolveGrantTenantId(principalOrUserId, tenantId)
  const grants = await loadUserGrants(userId, tid)

  if (grants.superAdmin) return nodes
  if (grants.byScope.some(g => g.scopeType === "global" && g.permissions.has(permission))) {
    return nodes
  }

  const result: T[] = []
  for (const node of nodes) {
    const resourceId = buildNodeResourceId(node.connId, node.node)
    if (checkGrants(grants, permission, "node", resourceId)) {
      result.push(node)
    }
  }
  return result
}

/**
 * Resolve the RBAC infrastructure-scope tree mask for a user. Mirrors
 * filterVmsByPermission's grant-loading. Returns null when unrestricted
 * (super admin / global scope) -- callers skip tree pruning then.
 */
export async function getRbacInfraScope(
  principalOrUserId: string | Principal,
  tenantId?: string,
  permission?: ScopePermissionFilter,
): Promise<RbacInfraScope | null> {
  const token = asTokenPrincipal(principalOrUserId)
  if (token) {
    // A token's permission set is flat (checkTokenPermission gates it); its
    // perimeter is the connection allow-list whatever the permission.
    return tokenInfraScope(token.connectionIds ?? null)
  }
  const userId = toUserId(principalOrUserId)
  const tid = resolveGrantTenantId(principalOrUserId, tenantId)
  const grants = await loadUserGrants(userId, tid)
  return deriveRbacInfraScope(grants, permission)
}

/**
 * The caller's RBAC infra scope, resolved from the request principal in one
 * call: null when unrestricted (super admin, a global grant of `permission`,
 * token without a connection allow-list) or when no principal resolves at
 * all, which the route's checkPermission has already rejected. Pass the
 * permission the route checked so the perimeter is where THAT permission was
 * granted, not the union of every assignment. Aggregate read routes resolve
 * this once and feed it to isFlatRecordVisible / the alert visibility ctx
 * (issue #525).
 */
export async function getCurrentRbacInfraScope(permission?: ScopePermissionFilter): Promise<RbacInfraScope | null> {
  const ctx = await getRBACContext()
  // No principal resolved (e.g. a rejected `Bearer pxc_` sent alongside a
  // session cookie): deny everything. Returning null here would mean
  // "unrestricted" and silently lift the aggregate-route RBAC mask — only a
  // genuine super admin or global grant is unrestricted.
  if (!ctx) return emptyDenyInfraScope()
  if (ctx.isAdmin) return null
  const principal = ctx.principal ?? ctx.userId
  if (!principal) return emptyDenyInfraScope()
  return getRbacInfraScope(principal, ctx.tenantId, permission)
}

export type GuestVisibilityCheck = (guest: {
  connId?: string
  node?: string
  type?: string
  vmid?: string | number
  tags?: string[] | string
  pool?: string
}) => boolean

/**
 * Load a user's grants ONCE and return a synchronous predicate telling whether
 * a single guest is visible. Same matching rules as filterVmsByPermission,
 * including tag/pool metadata, but usable from a hot path such as the SSE
 * delta gate where one DB round-trip per event is not acceptable.
 *
 * The grants are a snapshot: a long-lived subscriber keeps the perimeter it was
 * created with until it reconnects, exactly like getRbacInfraScope above.
 */
export async function loadGuestVisibilityCheck(
  principalOrUserId: string | Principal,
  permission: string = PERMISSIONS.VM_VIEW,
  tenantId?: string,
): Promise<GuestVisibilityCheck> {
  const token = asTokenPrincipal(principalOrUserId)
  if (token) {
    if (!token.permissions?.has(permission)) return () => false
    const allowed = token.connectionIds ? new Set(token.connectionIds) : null
    if (!allowed) return () => true
    return guest => guest.connId !== undefined && allowed.has(guest.connId)
  }

  const userId = toUserId(principalOrUserId)
  const tid = resolveGrantTenantId(principalOrUserId, tenantId)
  const grants = await loadUserGrants(userId, tid)

  return guest => {
    if (!guest.connId || !guest.node || !guest.type || guest.vmid === undefined) return false
    const resourceId = buildVmResourceId(guest.connId, guest.node, guest.type, String(guest.vmid))
    return checkGrants(grants, permission, "vm", resourceId, {
      tags: normalizeGuestTags(guest.tags),
      pool: guest.pool || undefined,
    })
  }
}

/**
 * Scope kinds that carry an infrastructure perimeter. Holding one of them
 * outranks any flat (vm/tag/pool) narrowing: an operator scoped to a whole
 * cluster keeps seeing every pool of that cluster, even when they also hold a
 * pool grant elsewhere (issue #262 acceptance criteria: no regression for
 * Global and Cluster/Connection scopes).
 */
const INFRA_GRANT_SCOPES = new Set(["global", "connection", "node"])

export type GuestScopePerimeter = {
  /**
   * True when the caller only holds flat scopes (vm/tag/pool), so everything a
   * connection-level route returns must be narrowed to what their guests
   * justify. False for admins, tokens and any infra-level grant: no narrowing.
   */
  restricted: boolean
  /** The caller holds `permission` on at least one grant, whatever its scope. */
  holdsPermission: boolean
  /** At least one guest currently hosted on this connection is visible. */
  hasVisibleGuests: boolean
  /** Pools the caller may see on this connection. Only set when `restricted`. */
  pools: Set<string>
  /** Nodes hosting at least one visible guest. Only set when `restricted`. */
  nodes: Set<string>
}

/**
 * Resolve what a flat-scoped caller (vm/tag/pool) may legitimately see on ONE
 * connection, derived from the guests they can already see there.
 *
 * `scopeMatches` can never satisfy a `"connection"` resource check for such a
 * caller (a connection carries no tag and no pool), so every connection-scoped
 * read route 403s on them, including the two the Create VM wizard needs
 * (issue #262). The perimeter below is what those routes use instead: let the
 * caller through when they hold the permission AND own a guest on the cluster,
 * then narrow the payload to `pools` / `nodes`.
 *
 * Nothing here widens what the user already knows: the inventory stream
 * already sends them their guests along with the cluster and node hosting them
 * (issue #633, guest-derived perimeter). It only stops the same routes from
 * answering with the whole cluster.
 *
 * Fails closed: an inventory cache miss yields `hasVisibleGuests: false`, so
 * the caller keeps the 403 rather than receiving an unnarrowed payload.
 */
export async function getGuestScopePerimeter(
  principalOrUserId: string | Principal,
  connId: string,
  permission: string = PERMISSIONS.CONNECTION_VIEW,
  tenantId?: string,
): Promise<GuestScopePerimeter> {
  const unrestricted: GuestScopePerimeter = {
    restricted: false,
    holdsPermission: true,
    hasVisibleGuests: false,
    pools: new Set<string>(),
    nodes: new Set<string>(),
  }

  // A token carries flat scope permissions plus a connection perimeter, never
  // a pool grant. checkTokenPermission already decided; nothing to widen.
  if (asTokenPrincipal(principalOrUserId)) return unrestricted

  const userId = toUserId(principalOrUserId)
  const tid = resolveGrantTenantId(principalOrUserId, tenantId)
  const grants = await loadUserGrants(userId, tid)
  if (grants.superAdmin) return unrestricted

  let holdsPermission = false
  const grantedPools = new Set<string>()
  for (const g of grants.byScope) {
    const carries = g.permissions.has(permission)
    if (carries) holdsPermission = true
    if (carries && INFRA_GRANT_SCOPES.has(g.scopeType)) {
      return { ...unrestricted, holdsPermission: true }
    }
    if (g.scopeType === "pool" && g.scopeTarget) grantedPools.add(g.scopeTarget)
  }

  // Guest-derived half: the pools and nodes the caller's own guests sit in.
  // Covers tag scopes too, which have no pool grant to read from.
  const isVisible = await loadGuestVisibilityCheck(principalOrUserId, PERMISSIONS.VM_VIEW, tid)
  const found = scanVisibleGuests(tid, isVisible, connId).get(connId)
  const pools = new Set<string>(grantedPools)

  for (const pool of found?.pools ?? []) pools.add(pool)

  return {
    restricted: true,
    holdsPermission,
    hasVisibleGuests: !!found,
    pools,
    nodes: found?.nodes ?? new Set<string>(),
  }
}

/**
 * Walk the cached inventory and collect, per connection, the nodes and pools
 * holding a guest the caller can see. Connections without a single visible
 * guest are absent from the map, which is what makes it usable as a gate.
 *
 * Reads the cache only: on a miss the caller is treated as seeing nothing,
 * which keeps every consumer fail-closed.
 */
function scanVisibleGuests(
  tenantId: string,
  isVisible: GuestVisibilityCheck,
  onlyConnId?: string,
): Map<string, { nodes: Set<string>; pools: Set<string>; vmids: Set<string> }> {
  const byConnection = new Map<string, { nodes: Set<string>; pools: Set<string>; vmids: Set<string> }>()

  for (const inventory of getTenantInventoriesFromCache(tenantId)) {
    for (const cluster of (inventory.clusters ?? []) as any[]) {
      const connId = cluster?.id
      if (!connId) continue
      if (onlyConnId !== undefined && connId !== onlyConnId) continue
      for (const node of (cluster.nodes ?? []) as any[]) {
        for (const guest of (node?.guests ?? []) as any[]) {
          if (
            !isVisible({
              connId,
              node: node.node,
              type: guest.type,
              vmid: guest.vmid,
              tags: guest.tags,
              pool: guest.pool,
            })
          ) {
            continue
          }
          let entry = byConnection.get(connId)
          if (!entry) {
            entry = { nodes: new Set<string>(), pools: new Set<string>(), vmids: new Set<string>() }
            byConnection.set(connId, entry)
          }
          if (node.node) entry.nodes.add(node.node)
          entry.vmids.add(String(guest.vmid))
          if (guest.pool) entry.pools.add(guest.pool)
        }
      }
    }
  }

  return byConnection
}

/**
 * Whether the caller may see a stored row about ONE guest (a deployment, a
 * move): a row that names a connection, a node and a VMID and says nothing of
 * the guest's tags. Granted by the infrastructure (connection, node), by the
 * guest itself, or, for a tag or pool scope, by the guest being one the caller
 * sees in the inventory.
 *
 * The grants and the inventory are read once: filter a whole list with it.
 */
export async function getCurrentGuestRowCheck(
  permission: string = PERMISSIONS.VM_VIEW,
): Promise<(row: { connId: string; node?: string | null; vmid: string | number }) => boolean> {
  const scope = await getCurrentRbacInfraScope(permission)
  if (scope === null) return () => true
  const strict: RbacInfraScope = { ...scope, guestDerived: false }
  if (!scope.guestDerived) return row => isFlatRecordVisible(strict, row)

  const ctx = await getRBACContext()
  if (!ctx) return () => false
  const isVisible = await loadGuestVisibilityCheck(ctx.principal, permission, ctx.tenantId)
  const seen = scanVisibleGuests(ctx.tenantId, isVisible)
  return row =>
    isFlatRecordVisible(strict, row) ||
    (seen.get(row.connId)?.vmids.has(String(row.vmid)) ?? false)
}

/**
 * Connections currently hosting at least one guest the caller can see.
 *
 * Companion of `filterVisibleConnections`, which stays strict on purpose: a
 * flat-scoped user has no business enumerating connections in the inventory.
 * Provisioning is the exception, since a VM cannot be created without naming a
 * cluster and a node, hence a separate opt-in helper rather than a relaxation
 * of the default perimeter.
 */
export async function getGuestVisibleConnectionIds(
  principalOrUserId: string | Principal,
  tenantId?: string,
): Promise<Set<string>> {
  if (asTokenPrincipal(principalOrUserId)) return new Set<string>()
  const tid = resolveGrantTenantId(principalOrUserId, tenantId)
  const isVisible = await loadGuestVisibilityCheck(principalOrUserId, PERMISSIONS.VM_VIEW, tid)
  return new Set(scanVisibleGuests(tid, isVisible).keys())
}

/**
 * Pools a caller may see on one connection. `restricted: false` means no
 * narrowing at all (admin, token, or an infra-level grant), so the caller
 * keeps the full list the connection exposes.
 *
 * Thin read of {@link getGuestScopePerimeter}; use that one directly when the
 * node perimeter or the gate decision is needed too.
 */
export async function getAccessiblePools(
  principalOrUserId: string | Principal,
  connId: string,
  tenantId?: string,
): Promise<{ restricted: boolean; pools: Set<string> }> {
  const perimeter = await getGuestScopePerimeter(
    principalOrUserId,
    connId,
    PERMISSIONS.CONNECTION_VIEW,
    tenantId,
  )
  return { restricted: perimeter.restricted, pools: perimeter.pools }
}

/**
 * Request-scoped wrapper over {@link getGuestScopePerimeter}: resolves the
 * caller from the session first. Returns null when there is no session user
 * (unauthenticated, or a token principal, which never holds a pool grant), so
 * a route can simply keep its 403 in that case.
 */
export async function getRequestGuestScopePerimeter(
  connId: string,
  permission: string = PERMISSIONS.CONNECTION_VIEW,
): Promise<GuestScopePerimeter | null> {
  const ctx = await getRBACContext()
  if (!ctx?.userId) return null
  return getGuestScopePerimeter(ctx.userId, connId, permission, ctx.tenantId)
}

/**
 * Boolean form of {@link getRequestGuestScopePerimeter} for the routes that
 * only need the gate, not the perimeter: connection-level facts (bridges, CPU
 * models, storage contents) a flat-scoped caller must be able to read to fill
 * in the creation wizard. Placement is cluster-wide by design, so the node in
 * the URL is not required to already host one of their guests.
 *
 * Use as `if (denied && !(await guestPerimeterAllows(id, PERMISSIONS.X))) return denied`.
 */
export async function guestPerimeterAllows(connId: string, permission: string): Promise<boolean> {
  const perimeter = await getRequestGuestScopePerimeter(connId, permission)
  return !!(perimeter?.holdsPermission && perimeter.hasVisibleGuests)
}

/**
 * What a caller may do on the storages of ONE connection for one permission
 * (issue #921).
 *
 * `restricted: false` means no narrowing: super admin, API token (its own
 * perimeter is the connection allow-list, judged by checkTokenPermission), or
 * a global / connection grant of `permission` covering the connection, which
 * reaches every storage of the cluster exactly as before storage scopes
 * existed. Otherwise `storages` holds the storage ids granted through a
 * `storage` scope on this connection, possibly none. Node, vm, tag and pool
 * grants never name a storage, so they add nothing here, the same answer
 * `scopeMatches` gives them for a "storage" resource.
 *
 * Routes use it two ways: to filter the storage lists their pickers consume
 * (a user is never offered a destination the server would refuse), and as a
 * perimeter fallback when the connection-level check denied a caller who
 * still holds the permission on some storage of that connection.
 */
export type StorageGrantPerimeter = {
  restricted: boolean
  storages: Set<string>
}

export async function getStorageGrantPerimeter(
  principalOrUserId: string | Principal,
  connId: string,
  permission: string,
  tenantId?: string,
): Promise<StorageGrantPerimeter> {
  const unrestricted: StorageGrantPerimeter = { restricted: false, storages: new Set<string>() }
  if (asTokenPrincipal(principalOrUserId)) return unrestricted

  const userId = toUserId(principalOrUserId)
  const tid = resolveGrantTenantId(principalOrUserId, tenantId)
  const grants = await loadUserGrants(userId, tid)
  if (grants.superAdmin) return unrestricted

  const storages = new Set<string>()
  const prefix = `${connId}:`
  for (const g of grants.byScope) {
    if (!grantsPermission(g.permissions, permission)) continue
    if (g.scopeType === "global") return unrestricted
    if (g.scopeType === "connection" && g.scopeTarget === connId) return unrestricted
    if (g.scopeType === "storage" && g.scopeTarget?.startsWith(prefix)) {
      storages.add(g.scopeTarget.slice(prefix.length))
    }
  }
  return { restricted: true, storages }
}

/**
 * Request-scoped {@link getStorageGrantPerimeter}: resolves the caller from the
 * session. Null when no principal resolves at all, which the route's own
 * checkPermission has already turned into a 401.
 */
export async function getRequestStorageGrantPerimeter(
  connId: string,
  permission: string,
): Promise<StorageGrantPerimeter | null> {
  const ctx = await getRBACContext()
  if (!ctx) return null
  if (ctx.isAdmin) return { restricted: false, storages: new Set<string>() }
  const principal = ctx.principal ?? ctx.userId
  if (!principal) return null
  return getStorageGrantPerimeter(principal, connId, permission, ctx.tenantId)
}

/**
 * Keep only the storages of `connId` the caller holds `permission` on.
 * `restricted: false` perimeters (and a null one, which only an unauthenticated
 * caller produces and the route has already rejected) leave the list intact.
 */
export function filterStoragesByGrant<T>(
  items: T[],
  perimeter: StorageGrantPerimeter | null,
  storageOf: (item: T) => string,
): T[] {
  if (!perimeter?.restricted) return items
  return items.filter(item => perimeter.storages.has(storageOf(item)))
}
