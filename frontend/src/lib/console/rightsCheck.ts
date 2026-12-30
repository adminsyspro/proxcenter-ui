// Whether an open console may stay open (roadmap#298).
//
// The routes that open a console check the caller's rights once. Before this,
// the console then lived until it ended, whatever happened to the account:
// rights removed, account disabled, web session revoked. Each console now
// carries a grant, written when it opens and never shown to the browser:
// who opened it, from which web session, in which tenant, on what. ws-proxy
// sends the grants of the consoles it carries to an internal route once a
// minute, and closes a console whose grant is refused here.
//
// The same rules as at opening, read for a named user since there is no
// browser request: account enabled, tenant unchanged, web session still valid,
// no 2FA enrollment pending, then the right on the target. A check that cannot
// complete (database or Proxmox unreachable) answers `unknown`: only an
// explicit refusal closes a console.

import { randomUUID } from 'node:crypto'

import { getToken } from 'next-auth/jwt'

import { sessionCookieName } from '@/lib/auth/cookies'
import { loadJwtContext, type JwtContext } from '@/lib/auth/jwtContext'
import { getPrincipal } from '@/lib/auth/principal'
import { evaluateSession } from '@/lib/auth/sessions'
import { getConnectionByIdOrNull } from '@/lib/connections/getConnection'
import { prisma } from '@/lib/db/prisma'
import { namespaceInScope } from '@/lib/k8s/namespaceScope'
import { isPodAccessEnabled } from '@/lib/k8s/podAccess/settings'
import { buildVmResourceId, kubernetesNamespaceScope, PERMISSIONS, userHoldsPermission } from '@/lib/rbac'
import { DEFAULT_TENANT_ID } from '@/lib/tenant/constants'
import { getTenantInfrastructureScope } from '@/lib/tenant/infraScope'
import { checkTenantGuestsScope } from '@/lib/vdc/guestScope'
import { audit } from '@/lib/audit'

/** What a console reaches. The permission follows from the kind, as at opening. */
export interface ConsoleTarget {
  kind: 'node' | 'guest' | 'pod'
  /** node, guest */
  connectionId?: string
  node?: string
  /** guest */
  type?: 'qemu' | 'lxc'
  vmid?: string
  /** pod */
  clusterId?: string
  namespace?: string
  pod?: string
}

export interface ConsoleGrant {
  /** One per console: the channels of a SPICE console share it. */
  id: string
  userId: string
  userEmail?: string
  /** The web session the console was opened from (`sessions.id`). */
  sid: string
  tenantId: string
  target: ConsoleTarget
  openedAt: number
}

export type RevokeCause =
  | 'account_disabled'
  | 'tenant_changed'
  | 'session_ended'
  | 'enrollment_required'
  | 'permission_removed'
  | 'guest_out_of_scope'
  | 'namespace_out_of_scope'
  | 'pod_access_disabled'
  | 'cluster_removed'
  | 'connection_removed'
  | 'invalid'

/** Flat on purpose: tsconfig strict:false does not narrow discriminated unions. */
export interface GrantVerdict {
  verdict: 'allowed' | 'refused' | 'unknown'
  cause?: RevokeCause
}

const ALLOWED: GrantVerdict = { verdict: 'allowed' }
const UNKNOWN: GrantVerdict = { verdict: 'unknown' }
const refused = (cause: RevokeCause): GrantVerdict => ({ verdict: 'refused', cause })

// ---------------------------------------------------------------------------
// Grant, written by the route that opens the console.

/**
 * The grant of a console the current request opens, or null when the caller
 * is not a signed-in user with a server-side session (an API token, a cookie
 * without `sid`): such a caller gets no console.
 */
export async function createConsoleGrant(req: Request, target: ConsoleTarget): Promise<ConsoleGrant | null> {
  const result = await getPrincipal()
  const principal = result.ok ? result.principal : null
  if (!principal || principal.kind !== 'session' || !principal.userId) return null
  const token = await getToken({
    req: req as any,
    secret: process.env.NEXTAUTH_SECRET || '',
    cookieName: sessionCookieName(),
  })
  const sid = typeof token?.sid === 'string' ? token.sid : null
  if (!sid) return null
  return {
    id: randomUUID(),
    userId: principal.userId,
    ...(principal.userEmail ? { userEmail: principal.userEmail } : {}),
    sid,
    tenantId: principal.tenantId,
    target,
    openedAt: Date.now(),
  }
}

// ---------------------------------------------------------------------------
// Parsing what ws-proxy sends back.

const str = (v: unknown, max = 256): v is string => typeof v === 'string' && v.length > 0 && v.length <= max

function parseTarget(raw: any): ConsoleTarget | null {
  if (!raw || typeof raw !== 'object') return null
  if (raw.kind === 'node' && str(raw.connectionId) && str(raw.node, 64)) {
    return { kind: 'node', connectionId: raw.connectionId, node: raw.node }
  }
  if (raw.kind === 'guest' && str(raw.connectionId) && str(raw.node, 64) && (raw.type === 'qemu' || raw.type === 'lxc') &&
    typeof raw.vmid === 'string' && /^\d{1,9}$/.test(raw.vmid)) {
    return { kind: 'guest', connectionId: raw.connectionId, node: raw.node, type: raw.type, vmid: raw.vmid }
  }
  if (raw.kind === 'pod' && str(raw.clusterId) && str(raw.namespace, 63) && str(raw.pod, 253)) {
    return { kind: 'pod', clusterId: raw.clusterId, namespace: raw.namespace, pod: raw.pod }
  }
  return null
}

/** A grant as ws-proxy sent it back, or null when it is not one. */
export function parseConsoleGrant(raw: any): ConsoleGrant | null {
  if (!raw || typeof raw !== 'object') return null
  const target = parseTarget(raw.target)
  if (!target || !str(raw.id, 64) || !str(raw.userId) || !str(raw.sid) || !str(raw.tenantId)) return null
  return {
    id: raw.id,
    userId: raw.userId,
    ...(str(raw.userEmail, 320) ? { userEmail: raw.userEmail } : {}),
    sid: raw.sid,
    tenantId: raw.tenantId,
    target,
    openedAt: typeof raw.openedAt === 'number' && Number.isFinite(raw.openedAt) ? raw.openedAt : Date.now(),
  }
}

// ---------------------------------------------------------------------------
// The check, for a batch: each lookup is made once per batch.

export interface CheckDeps {
  loadContext: (userId: string, sid: string) => Promise<JwtContext>
  holdsPermission: typeof userHoldsPermission
  namespaceScope: typeof kubernetesNamespaceScope
  podAccessEnabled: () => Promise<boolean>
  clusterInTenant: (clusterId: string, tenantId: string) => Promise<boolean>
  /** Whether the tenant may still reach the connection, as getConnectionById decides at opening. */
  connectionReachable: (userId: string, tenantId: string, connectionId: string) => Promise<boolean>
  /** provider, msp or iaas: a node shell is for the first two only, as at opening (denyIaasTenant). */
  tenantKind: (tenantId: string) => Promise<string>
  /** null when the guest is inside the tenant's vDC (or the tenant has none), else the refusal status. */
  guestScope: (tenantId: string, target: ConsoleTarget) => Promise<number | null>
}

async function clusterInTenant(clusterId: string, tenantId: string): Promise<boolean> {
  const row = await prisma.kubernetesCluster.findFirst({ where: { id: clusterId, tenantId }, select: { id: true } })
  return !!row
}

/**
 * The tenant still owns the connection or holds an enabled vDC on it; the
 * provider reaches a connection of another tenant with connection.view on it.
 * The rules getConnectionById applies at opening, read without decrypting the token.
 */
async function connectionReachable(userId: string, tenantId: string, connectionId: string): Promise<boolean> {
  const row = await prisma.connection.findUnique({ where: { id: connectionId }, select: { tenantId: true } })
  if (!row) return false
  if ((row.tenantId ?? DEFAULT_TENANT_ID) === tenantId) return true
  if (tenantId === DEFAULT_TENANT_ID) return userHoldsPermission(userId, tenantId, PERMISSIONS.CONNECTION_VIEW, 'connection', connectionId)
  const vdc = await prisma.vdc.findFirst({ where: { tenantId, connectionId, enabled: true }, select: { id: true } })
  return !!vdc
}

async function tenantKind(tenantId: string): Promise<string> {
  return (await getTenantInfrastructureScope(tenantId, { ignoreVdcContext: true })).kind
}

/** The vDC boundary of a guest, as at opening; a node change inside the vDC is accepted. */
async function guestScope(tenantId: string, target: ConsoleTarget): Promise<number | null> {
  const infra = await getTenantInfrastructureScope(tenantId, { ignoreVdcContext: true })
  if (infra.kind !== 'iaas') return null
  const conn = await getConnectionByIdOrNull(target.connectionId as string, tenantId)
  if (!conn) return 404
  const denied = await checkTenantGuestsScope(tenantId, conn, target.connectionId as string, target.type as string, null, [target.vmid as string], true, infra)
  return denied ? denied.status : null
}

// Resolved at call time: a module that imports this one for createConsoleGrant
// does not need the lookups to exist at load (route tests mock them away).
export const defaultCheckDeps: CheckDeps = {
  loadContext: (userId, sid) => loadJwtContext(userId, sid),
  holdsPermission: (...args) => userHoldsPermission(...args),
  namespaceScope: (...args) => kubernetesNamespaceScope(...args),
  podAccessEnabled: () => isPodAccessEnabled(),
  clusterInTenant,
  connectionReachable,
  tenantKind,
  guestScope,
}

function memo<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  let hit = cache.get(key)
  if (!hit) {
    hit = load()
    cache.set(key, hit)
  }
  return hit
}

/** The lookups of one batch, each made once whatever the number of consoles asking. */
function batchLookups(deps: CheckDeps) {
  const cache = new Map<string, Promise<unknown>>()
  const once = <T>(key: string, load: () => Promise<T>) => memo(cache as Map<string, Promise<T>>, key, load)
  const k = (...parts: unknown[]) => parts.map(String).join('\u0000')
  return {
    loadContext: (userId: string, sid: string) => once(k('ctx', userId, sid), () => deps.loadContext(userId, sid)),
    holdsPermission: (userId: string, tenantId: string, permission: string, type: 'connection' | 'vm', resourceId: string) =>
      once(k('perm', userId, tenantId, permission, type, resourceId), () => deps.holdsPermission(userId, tenantId, permission, type, resourceId)),
    podAccessEnabled: () => once('pod-switch', () => deps.podAccessEnabled()),
    clusterInTenant: (clusterId: string, tenantId: string) => once(k('cluster', clusterId, tenantId), () => deps.clusterInTenant(clusterId, tenantId)),
    connectionReachable: (userId: string, tenantId: string, connectionId: string) =>
      once(k('conn', userId, tenantId, connectionId), () => deps.connectionReachable(userId, tenantId, connectionId)),
    tenantKind: (tenantId: string) => once(k('kind', tenantId), () => deps.tenantKind(tenantId)),
    guestScope: (tenantId: string, target: ConsoleTarget) =>
      once(k('guest', tenantId, target.connectionId, target.type, target.vmid), () => deps.guestScope(tenantId, target)),
    namespaceScope: (userId: string, clusterId: string, tenantId: string) =>
      once(k('ns', userId, clusterId, tenantId), () => deps.namespaceScope(userId, PERMISSIONS.K8S_EXEC, clusterId, tenantId)),
  }
}

type Lookups = ReturnType<typeof batchLookups>

async function checkTarget(grant: ConsoleGrant, look: Lookups): Promise<GrantVerdict> {
  const { userId, tenantId, target } = grant
  if (target.kind === 'node') {
    const kind = await look.tenantKind(tenantId)
    if (kind !== 'provider' && kind !== 'msp') return refused('permission_removed')
    if (!(await look.connectionReachable(userId, tenantId, target.connectionId as string))) return refused('connection_removed')
    const ok = await look.holdsPermission(userId, tenantId, PERMISSIONS.NODE_CONSOLE, 'connection', target.connectionId as string)
    return ok ? ALLOWED : refused('permission_removed')
  }
  if (target.kind === 'guest') {
    if (!(await look.connectionReachable(userId, tenantId, target.connectionId as string))) return refused('connection_removed')
    const resourceId = buildVmResourceId(target.connectionId as string, target.node as string, target.type as string, target.vmid as string)
    if (!(await look.holdsPermission(userId, tenantId, PERMISSIONS.VM_CONSOLE, 'vm', resourceId))) return refused('permission_removed')
    const status = await look.guestScope(tenantId, target)
    if (status === null) return ALLOWED
    return status === 403 || status === 404 ? refused('guest_out_of_scope') : UNKNOWN
  }
  if (!(await look.clusterInTenant(target.clusterId as string, tenantId))) return refused('cluster_removed')
  if (!(await look.podAccessEnabled())) return refused('pod_access_disabled')
  const scope = await look.namespaceScope(userId, target.clusterId as string, tenantId)
  if (!scope.all && scope.projects.length === 0) return refused('permission_removed')
  return namespaceInScope(scope, target.namespace) ? ALLOWED : refused('namespace_out_of_scope')
}

/**
 * The closing row of a node or guest console closed for its rights, under the
 * user who opened it. A pod terminal has its closing row already, written by
 * /api/internal/k8s-exec/closed once ws-proxy reports the end (reason `revoked`).
 */
export async function auditRevokedConsole(grant: ConsoleGrant, cause: RevokeCause): Promise<void> {
  const { target } = grant
  if (target.kind === 'pod') return
  const isNode = target.kind === 'node'
  let category: 'nodes' | 'containers' | 'vms' = 'vms'
  if (isNode) category = 'nodes'
  else if (target.type === 'lxc') category = 'containers'
  await audit({
    action: 'console.close',
    category,
    resourceType: isNode ? 'node' : (target.type as string),
    resourceId: isNode ? (target.node as string) : (target.vmid as string),
    status: 'success',
    tenantId: grant.tenantId,
    userId: grant.userId,
    ...(grant.userEmail ? { userEmail: grant.userEmail } : {}),
    details: {
      connectionId: target.connectionId,
      node: target.node,
      reason: 'revoked',
      cause,
      durationSeconds: Math.max(0, Math.round((Date.now() - grant.openedAt) / 1000)),
    },
  })
}

/** One verdict per grant id. A grant that is not one is refused. */
export async function checkConsoleGrants(rawGrants: unknown[], deps: CheckDeps = defaultCheckDeps): Promise<Map<string, GrantVerdict>> {
  const look = batchLookups(deps)
  const out = new Map<string, GrantVerdict>()

  const verdictOf = async (grant: ConsoleGrant): Promise<GrantVerdict> => {
    try {
      const ctx = await look.loadContext(grant.userId, grant.sid)
      if (!ctx.enabled) return refused('account_disabled')
      if (!ctx.tenantEnabled || ctx.tenantId !== grant.tenantId) return refused('tenant_changed')
      if (!evaluateSession(ctx.session).alive) return refused('session_ended')
      if (ctx.mustEnroll2fa) return refused('enrollment_required')
      return await checkTarget(grant, look)
    } catch (e: any) {
      console.error('[console-rights] check failed, the console stays open:', e?.message ?? e)
      return UNKNOWN
    }
  }

  await Promise.all(rawGrants.map(async raw => {
    const id = typeof (raw as any)?.id === 'string' ? (raw as any).id.slice(0, 64) : null
    if (!id) return
    const grant = parseConsoleGrant(raw)
    out.set(id, grant ? await verdictOf(grant) : refused('invalid'))
  }))
  return out
}
