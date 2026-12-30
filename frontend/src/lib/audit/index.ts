// src/lib/audit/index.ts
import { headers } from "next/headers"

import { nanoid } from "nanoid"
import type { Prisma } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"
import { getCurrentTenantId } from "@/lib/tenant"
import { getPrincipal, getTokenPrincipalContext } from "@/lib/auth/principal"
import { forwardAuditEvent } from "@/lib/syslog/forwarder"
import { clientIpFromHeaders } from "@/lib/net/clientIp"

import { withAuditOrigin } from "./origin"
import { markAuditExplicit } from "./scope"
import { isServiceAccountEmail } from "@/lib/service-accounts"

export type AuditCategory =
  | "auth"           // Connexion, déconnexion, changement de mot de passe
  | "users"          // Gestion des utilisateurs
  | "connections"    // Gestion des connexions Proxmox
  | "vms"            // Actions sur les VMs
  | "containers"     // Actions sur les containers
  | "nodes"          // Actions sur les nodes
  | "storage"        // Actions sur le stockage
  | "backups"        // Actions sur les backups
  | "settings"       // Modifications de configuration
  | "system"         // Actions système
  | "security"       // Actions de sécurité (RBAC, permissions)
  | "templates"      // Actions cloud-init templates / blueprints
  | "migration"      // Migration ESXi → Proxmox
  | "admin"          // Admin actions (tenants, etc.)
  | "sdn"            // SDN (zones, vnets, apply)
  | "api_tokens"    // Tokens API (creation, revocation, refus)
  // Route-wrapper categories (issue #1105): every mutating route lands in one
  // of these when it has no explicit audit call of its own.
  | "firewall"       // Datacenter, node and guest firewall
  | "ha"             // HA resources and groups
  | "cluster"        // Cluster-level operations (join, options, ceph)
  | "automation"     // DRS, rolling updates, host drains
  | "replication"    // Replication jobs and site recovery
  | "alerts"         // Alerts, notifications, reports
  | "k8s"            // Kubernetes cluster actions
  | "vdi"            // VDI pools, desktops, entitlements and sessions (roadmap#285)

export type AuditAction =

  // Auth
  | "login"
  | "logout"
  | "login_failed"
  | "login_locked"
  | "login_unlocked"
  | "password_changed"
  | "sessions_revoked"
  | "session_revoked_single"
  | "sessions_revoked_all"

  // CRUD
  | "create"
  | "read"
  | "update"
  | "delete"

  // VM/Container actions
  | "start"
  | "stop"
  | "restart"
  | "suspend"
  | "resume"
  | "migrate"
  | "clone"
  | "snapshot"
  | "backup"
  | "restore"

  // Interactive console opened (noVNC on a QEMU VM or an LXC container)
  | "console.open"
  // Interactive console closed (a pod terminal, with its duration)
  | "console.close"

  // Other
  | "export"
  | "import"
  | "test"
  | "health"
  | "logs"
  | "enable"
  | "disable"
  | "provision"
  | "cordon"
  | "drain"
  | "scale"
  | "rollback"
  | "workers"

  // SSH command catalog (roadmap#107)
  | "ssh_command_refused"

  // RBAC
  | "rbac_role_created"
  | "rbac_role_updated"
  | "rbac_role_publication_changed"
  | "rbac_role_ceiling_refused"
  | "rbac_service_desk_assigned"
  | "rbac_service_desk_updated"
  | "rbac_service_desk_revoked"
  | "rbac_role_deleted"
  | "rbac_role_assigned"
  | "rbac_role_revoked"
  | "rbac_assignment_updated"

  // Tenants
  | "tenant.create"
  | "tenant.update"
  | "tenant.delete"
  | "tenant.switch"
  | "tenant.add_user"
  | "tenant.remove_user"

  // SDN
  | "sdn.apply"

  // An action the assistant proposed and the user approved on its card
  // (roadmap#188), written by /api/v1/ai/actions/execute for every outcome
  | "ai.action"

  // Site Recovery, one guest of a plan (ui#943)
  | "dr.guest_failover"
  | "dr.guest_failback"
  | "dr.guest_failback_cutover"
  | "dr.guest_failback_cancel"

  // Encryption keys of the stored secrets (roadmap#311)
  | "encryption.rotate_dek"
  | "encryption.retire_dek"
  | "encryption.change_kek"
  | "encryption.set_kek"
  | "encryption.recovery_key"

  // Proxmox resource pools
  | "pool.create"
  | "pool.update"
  | "pool.delete"

  // API tokens
  | "apitoken.create"
  // Deleting a token removes the row outright; "apitoken.revoke" is KEPT
  // because journal entries written before that change still carry it, and an
  // audit vocabulary may never lose a term it has already published.
  | "apitoken.delete"
  | "apitoken.rotate"
  | "apitoken.update"
  | "apitoken.revoke"
  | "apitoken.denied"
  | "apitoken.write"
  // One tool run by an external AI assistant (roadmap#284): read only.
  | "apitoken.mcp_call"

  // kubectl through ProxCenter's relay: written by the orchestrator, one row
  // per pod shell, attach, port-forward or proxy (the other writes are
  // create, update and delete; reads of Secrets and refusals are read).
  // kubectl.refused: a relay token ProxCenter did not accept.
  | "kubectl.exec"
  | "kubectl.attach"
  | "kubectl.port_forward"
  | "kubectl.proxy"
  | "kubectl.refused"

  // TLS
  | "tls.issue"
  | "tls.import"
  | "tls.selfsign"
  | "tls.activate"
  | "tls.settings"

  // 2FA
  | "2fa_enrolled"
  | "2fa_disabled"
  | "2fa_login_failed"
  | "2fa_recovery_used"
  | "2fa_recovery_low"
  | "2fa_recovery_regenerated"
  | "2fa_required_for_user"
  | "2fa_requirement_cleared"

  // Route-wrapper verbs (issue #1105), chosen by the route path
  | "upgrade"
  | "reboot"
  | "shutdown"
  | "maintenance"
  // Per-host Ceph noout set or removed around a maintenance (ui#1164)
  | "ceph_noout"
  // Ceph daemon started, stopped or restarted, and OSD / monitor / manager created from the node Ceph tab (ui#1164)
  | "ceph_service"
  // OSD in, out, scrub or deep-scrub from the Ceph cockpit; the details name which one
  | "ceph_osd"
  | "ceph_create"
  // Ceph provisioning from the cockpit (ui#1450): pools, OSD creation and destruction, package install, initialization
  | "ceph_pool_create"
  | "ceph_pool_update"
  | "ceph_pool_delete"
  | "ceph_osd_create"
  | "ceph_osd_destroy"
  | "ceph_install"
  | "ceph_init"
  | "execute"
  | "apply"
  | "sync"
  | "run"
  | "acknowledge"
  | "resolve"
  | "failover"
  | "failback"
  | "cancel"

  // Rows past the retention policy deleted by lib/audit/retentionSweeper.ts
  | "audit_purge"

  // Orchestrator rows (issue #1105), written by the Go backend and relayed to syslog
  | "drs.migrate"
  | "rolling.start"
  | "rolling.step"
  | "rolling.finish"
  | "drain.start"
  | "drain.step"
  | "drain.finish"
  | "replication.sync"
  | "replication.fix"
  | "drill.run"
  // Micro-segmentation lifecycle, written by the orchestrator (internal/microseg/audit.go)
  | "microseg.apply"
  | "microseg.state"
  | "microseg.egress_state"
  | "microseg.emergency_stop"
  | "microseg.restore"
  | "microseg.remove"
  // Micro-segmentation draft writes, written by the Next relay (lib/microseg/proxyRoutes.ts)
  | "microseg.policy.update"
  | "microseg.policy.discard"
  | "microseg.zone.create"
  | "microseg.zone.update"
  | "microseg.zone.delete"
  | "microseg.flow.create"
  | "microseg.flow.update"
  | "microseg.flow.delete"
  | "microseg.assignment.create"
  | "microseg.assignment.update"
  | "microseg.assignment.delete"
  | "microseg.assignment.move"
  | "microseg.selection.create"
  | "microseg.selection.update"
  | "microseg.selection.delete"
  | "microseg.exception.create"
  | "microseg.exception.update"
  | "microseg.exception.delete"
  | "microseg.members.set"
  | "microseg.suggestions.resolve"
  | "microseg.confirm_writes"
  | "microseg.check"
  | "microseg.cluster.associate"
  | "microseg.cluster.dissociate"
  | "microseg.cluster_firewall.enable"
  // Firewalling draft published in one call (app/api/v1/firewall/publish)
  | "firewall.publish"
  // VDI (roadmap#285)
  | "license.usage.reset"
  | "vdi.pool.create"
  | "vdi.pool.update"
  | "vdi.pool.version"
  | "vdi.pool.delete"
  | "vdi.tenant_networks.update"
  | "vdi.domain.create"
  | "vdi.domain.update"
  | "vdi.domain.delete"
  | "vdi.domain.test"
  // The directory or its service account stopped working, found by a sign-in (lib/vdi/domainState.ts)
  | "vdi.domain.unavailable"
  | "vdi.template.build"
  | "vdi.template.build_delete"
  | "vdi.template.edit"
  | "vdi.entitlement.create"
  | "vdi.entitlement.delete"
  | "vdi.app.create"
  | "vdi.app.update"
  | "vdi.app.delete"
  | "vdi.app.entitle"
  | "vdi.app.unentitle"
  // Opened by a portal user in a session that was open already
  | "vdi.app.launch"
  | "vdi.desktop.assign"
  | "vdi.desktop.unassign"
  | "vdi.desktop.retry"
  | "vdi.desktop.delete"
  // Left as it is by the deletion of what its pool lived in (lib/vdi/abandonPools.ts)
  | "vdi.desktop.abandon"
  | "vdi.desktop.power"
  | "vdi.desktop.address_refused"
  | "vdi.desktop.account"
  | "vdi.desktop.provision"
  | "vdi.desktop.prepare"
  | "vdi.desktop.domain_join"
  | "vdi.desktop.domain_leave"
  | "vdi.desktop.certificate_accept"
  // A server of applications: closed to new people or open again, and one of them signed out
  | "vdi.server.maintenance"
  | "vdi.server.session_close"
  // A domain account let into one, or taken out with its rights
  | "vdi.server.account"
  | "vdi.session.start"
  | "vdi.session.end"
  | "vdi.session.disconnect"
  | "vdi.session.credentials"
  | "vdi.portal.login"
  | "vdi.portal.login_failed"
  | "vdi.portal.logout"
  | "vdi.portal.create"
  | "vdi.portal.update"
  | "vdi.portal.delete"
  | "vdi.realm.create"
  | "vdi.realm.update"
  | "vdi.realm.delete"
  | "vdi.user.disable"
  | "vdi.user.enable"
  | "vdi.user.update"

export type AuditStatus = "success" | "failure" | "warning"

export interface AuditLogEntry {
  action: AuditAction
  category: AuditCategory
  resourceType?: string
  resourceId?: string
  resourceName?: string
  details?: Record<string, any>
  status?: AuditStatus
  errorMessage?: string

  // Ces champs sont auto-remplis si non fournis
  userId?: string
  userEmail?: string
  ipAddress?: string
  userAgent?: string
  apiTokenId?: string
  /** Tenant of the row when the caller knows it better than the ambient
   * request (a token refused before its principal resolves). */
  tenantId?: string
  /** Where the row comes from. 'vdi-portal': the actor is a VDI portal user,
   * given whole by the caller (userEmail, ipAddress, userAgent from the
   * portal's signed claims); the ambient admin session and request headers are
   * never consulted. Default 'app'. */
  source?: 'app' | 'vdi-portal'
}

/**
 * Enregistre une entrée dans les logs d'audit. La table `audit_logs.details`
 * est désormais JSONB (Postgres), donc on stocke l'objet JS tel quel — plus
 * besoin de JSON.stringify côté caller. Si les infos de session / headers ne
 * sont pas fournies par l'appelant, on tente de les récupérer depuis la
 * requête en cours (best-effort, l'absence n'est jamais bloquante).
 *
 * `tx` (optional, LAST parameter): pass a Prisma interactive-transaction
 * client to make this audit row atomic with a state change the caller is
 * making in the same `prisma.$transaction(...)` — e.g. api-tokens creation
 * and revocation (Task 11 fix round 1), where a lost audit row would either
 * strand an active, unlogged credential (create) or silently fail to record
 * a revocation (revoke). Every existing call site omits it and keeps using
 * the default `prisma` client — behavior is unchanged when omitted.
 */
export async function audit(entry: AuditLogEntry, tx?: Prisma.TransactionClient): Promise<string> {
  // Flagged at call time, before any await: a route that fires audit() without
  // awaiting it still counts as explicitly audited when withAudit() checks the
  // scope after the handler returns (issue #1105).
  markAuditExplicit()

  // An approved assistant action tags every row it causes (roadmap#188);
  // outside one this is entry.details itself. Read before any await: the
  // origin is switched off as soon as the dispatch returns, and a row the
  // handler fired without awaiting it belongs to the action all the same.
  const details = withAuditOrigin(entry.details)

  const id = nanoid()
  const timestamp = new Date()

  // Récupérer les infos de session si non fournies
  let userId = entry.userId
  let userEmail = entry.userEmail
  let ipAddress = entry.ipAddress
  let userAgent = entry.userAgent

  let apiTokenId = entry.apiTokenId

  const fromPortal = entry.source === 'vdi-portal'

  if (!fromPortal && (!userId || !userEmail)) {
    try {
      const tokenCtx = await getTokenPrincipalContext()
      if (tokenCtx.principal) {
        // Token call: attribute to the token, keep user fields null (D13).
        apiTokenId = apiTokenId || tokenCtx.principal.tokenId
      } else if (!tokenCtx.rejected) {
        const result = await getPrincipal()
        if (result.principal?.userId) {
          userId = userId || result.principal.userId
          userEmail = userEmail || result.principal.userEmail
        }
      }
      // rejected: best-effort, leave both user and token attribution null.
    } catch {
      // Pas de session (ex: login)
    }
  }

  // A row written for a service account's token, a refusal included, also
  // names the account (issue #1404): it keeps saying who acted once the
  // token is deleted.
  if (!fromPortal && apiTokenId && !userId) {
    try {
      const token = await prisma.apiToken.findUnique({
        where: { id: apiTokenId },
        select: { serviceAccount: { select: { id: true, email: true } } },
      })
      if (token?.serviceAccount) {
        userId = token.serviceAccount.id
        userEmail = userEmail || token.serviceAccount.email
      }
    } catch {
      // Attribution is best effort: the row is written anyway.
    }
  }

  if (!fromPortal && (!ipAddress || !userAgent)) {
    try {
      const headersList = await headers()

      // Only the hop our trusted proxies appended; null when it cannot be
      // resolved rather than a client-supplied value.
      ipAddress = ipAddress || (await clientIpFromHeaders(headersList)) || undefined
      userAgent = userAgent || headersList.get("user-agent") || "unknown"
    } catch {
      // Headers non disponibles
    }
  }

  // Get tenant ID for scoping
  let tenantId = entry.tenantId || "default"
  if (!entry.tenantId) {
    try {
      tenantId = await getCurrentTenantId()
    } catch {
      // Fallback to default (e.g. during login before session exists)
    }
  }

  const client = tx ?? prisma
  await client.auditLog.create({
    data: {
      id,
      tenantId,
      timestamp,
      userId: userId || null,
      userEmail: userEmail || null,
      action: entry.action,
      category: entry.category,
      resourceType: entry.resourceType || null,
      resourceId: entry.resourceId || null,
      resourceName: entry.resourceName || null,
      details: (details ?? null) as Prisma.InputJsonValue,
      ipAddress: ipAddress || null,
      userAgent: userAgent || null,
      status: entry.status || "success",
      errorMessage: entry.errorMessage || null,
      apiTokenId: apiTokenId || null,
      // Rows written by the Go orchestrator carry 'orchestrator' (#1105) and
      // reach syslog through lib/syslog/orchestratorRelay.ts; everything
      // written here is forwarded below and must never be relayed twice.
      source: entry.source ?? "app",
    },
  })

  // Syslog / SIEM fan-out (#184), fire-and-forget: the row is in the database
  // before a collector hears of it, and a slow or dead collector can never fail
  // or delay the action the user just performed. When `tx` is set the row is
  // not committed yet; a rolled-back transaction would leave a phantom line in
  // the SIEM, accepted for the two token routes that use it.
  void forwardAuditEvent({
    id,
    timestamp,
    tenantId,
    userId: userId || null,
    userEmail: userEmail || null,
    apiTokenId: apiTokenId || null,
    action: entry.action,
    category: entry.category,
    resourceType: entry.resourceType || null,
    resourceId: entry.resourceId || null,
    resourceName: entry.resourceName || null,
    details: details ?? null,
    ipAddress: ipAddress || null,
    userAgent: userAgent || null,
    status: entry.status || "success",
    errorMessage: entry.errorMessage || null,
  }).catch(() => {})

  return id
}

/**
 * Raccourci pour les audits d'authentification
 */
export async function auditAuth(
  action: "login" | "logout" | "login_failed" | "password_changed",
  userEmail: string,
  details?: Record<string, any>,
  status: AuditStatus = "success",
  errorMessage?: string
) {
  return audit({
    action,
    category: "auth",
    userEmail,
    details,
    status,
    errorMessage,
  })
}

/**
 * Raccourci pour les audits de ressources (CRUD)
 */
export async function auditResource(
  action: AuditAction,
  category: AuditCategory,
  resourceType: string,
  resourceId: string,
  resourceName?: string,
  details?: Record<string, any>,
  status: AuditStatus = "success",
  errorMessage?: string
) {
  return audit({
    action,
    category,
    resourceType,
    resourceId,
    resourceName,
    details,
    status,
    errorMessage,
  })
}

/**
 * Récupère les logs d'audit avec filtres et pagination.
 *
 * The legacy raw-SQL version surfaced rows in the SQLite shape (snake_case
 * columns, ISO-string timestamps, JSON-string details). We translate the
 * Prisma rows back into that wire shape so the API consumer (which the
 * `/api/v1/audit` route forwards verbatim to the frontend) keeps the same
 * field names and value types after the cutover.
 */
export async function getAuditLogs(options: {
  tenantId: string
  limit?: number
  offset?: number
  category?: AuditCategory
  action?: AuditAction
  userId?: string
  resourceType?: string
  resourceId?: string
  status?: AuditStatus
  startDate?: string
  endDate?: string
  search?: string
}): Promise<{
  data: Array<Record<string, unknown>>
  meta: { total: number; limit: number; offset: number }
}> {
  const limit = options.limit ?? 100
  const offset = options.offset ?? 0

  const where: Prisma.AuditLogWhereInput = { tenantId: options.tenantId }
  if (options.category) where.category = options.category
  if (options.action) where.action = options.action
  if (options.userId) where.userId = options.userId
  if (options.resourceType) where.resourceType = options.resourceType
  if (options.resourceId) where.resourceId = options.resourceId
  if (options.status) where.status = options.status

  if (options.startDate || options.endDate) {
    const ts: Prisma.DateTimeFilter = {}
    if (options.startDate) ts.gte = new Date(options.startDate)
    if (options.endDate) ts.lte = new Date(options.endDate)
    where.timestamp = ts
  }

  if (options.search) {
    // Mirror the legacy LIKE %term% across user_email / resource_name / action.
    // Postgres supports `mode: 'insensitive'`; we keep it case-sensitive here
    // to stay byte-for-byte compatible with the SQLite behaviour. Flip the
    // mode flag once the consumer is confirmed insensitive-friendly.
    const term = options.search
    where.OR = [
      { userEmail: { contains: term } },
      { resourceName: { contains: term } },
      { action: { contains: term } },
    ]
  }

  const [total, rows] = await Promise.all([
    prisma.auditLog.count({ where }),
    prisma.auditLog.findMany({
      where,
      orderBy: { timestamp: "desc" },
      take: limit,
      skip: offset,
    }),
  ])

  // Token-attributed rows show the token's name and prefix as their actor.
  // One lookup for the whole page; no foreign key on purpose, so a deleted
  // token simply resolves to nulls.
  // Not tenant-filtered: rows are already confined to options.tenantId, and
  // the denial rows of a rejected token (expired, wrong tenant) land in the
  // default tenant, whose provider viewers see every token; a tenant filter
  // would mislabel those as deleted.
  const tokenIds = [...new Set(rows.map(row => row.apiTokenId).filter((id): id is string => !!id))]
  const tokens = tokenIds.length
    ? await prisma.apiToken.findMany({
        where: { id: { in: tokenIds } },
        select: { id: true, name: true, tokenPrefix: true },
      })
    : []
  const tokensById = new Map(tokens.map(token => [token.id, token]))

  // Rows written by a service account token name the account (issue #1404);
  // a deleted account keeps its address on the row.
  const accountIds = [...new Set(rows.filter(row => row.apiTokenId && isServiceAccountEmail(row.userEmail)).map(row => row.userId as string))]
  const accounts = accountIds.length
    ? await prisma.user.findMany({ where: { id: { in: accountIds }, serviceAccount: true }, select: { id: true, name: true } })
    : []
  const accountNames = new Map(accounts.map(account => [account.id, account.name]))

  // Re-map Prisma camelCase + JSONB → legacy SQLite snake_case + JSON-string
  // shape so the public response wire contract is unchanged.
  const data = rows.map(row => ({
    id: row.id,
    timestamp: row.timestamp.toISOString(),
    user_id: row.userId,
    user_email: row.userEmail,
    action: row.action,
    category: row.category,
    resource_type: row.resourceType,
    resource_id: row.resourceId,
    resource_name: row.resourceName,
    details: row.details === null || row.details === undefined ? null : JSON.stringify(row.details),
    ip_address: row.ipAddress,
    user_agent: row.userAgent,
    status: row.status,
    error_message: row.errorMessage,
    tenant_id: row.tenantId,
    api_token_id: row.apiTokenId,
    api_token_name: (row.apiTokenId && tokensById.get(row.apiTokenId)?.name) || null,
    api_token_prefix: (row.apiTokenId && tokensById.get(row.apiTokenId)?.tokenPrefix) || null,
    service_account_name: (row.userId && accountNames.get(row.userId)) || null,
  }))

  return { data, meta: { total, limit, offset } }
}
