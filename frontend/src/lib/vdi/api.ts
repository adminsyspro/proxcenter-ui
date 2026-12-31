/**
 * Shared pieces of the VDI routes (roadmap#285): body schemas, the scope check
 * of a pool (which connection, vDC and template a tenant may use) and the
 * shapes sent to the UI.
 *
 * Scope: a tenant renting vDCs (operating model `iaas`) builds its pools in
 * one of its vDCs, from a template of that vDC's PVE pool; the provider and an
 * MSP tenant running its own clusters use their own connections. Every refusal
 * is a bare code: a name outside the caller's scope never leaves the server.
 */
import type { VdiDesktop, VdiPool } from "@prisma/client"
import { SASL_MECHANISMS } from "ldapts"
import { z } from "zod"

import { prisma } from "@/lib/db/prisma"
import { DEFAULT_TENANT_ID } from "@/lib/tenant"
import { normalizeCertificatePem } from "@/lib/tls/pem"

import { isAppIdentity, isAppName, isProgramArgs, isProgramPath } from "./appFields"
import { APPS_LIMITS, isApps, storedInfo } from "./appsPool"
import { isPrepared } from "./assign"
import { dnsName } from "./broker/schemas"
import { parseDn } from "./directory"
import type { VdiUser } from "./guard"
import { checkPoolNetworks, networkContains, normalizeNetwork, tenantNetworks } from "./networks"
import { filesHaveClipboard, NEW_POOL_REDIRECTIONS, NEW_POOL_RULES, POWER_POLICIES, RULE_LIMITS, WATERMARK } from "./poolRules"
import { sourcesError } from "./rdpSources"
import { WINDOWS_NAME } from "./rdpSteps"
import type { ReconcilerGuest } from "./reconciler"
import { templateOs } from "./templateOs"

/** A VM name PVE accepts once `{n}` is replaced: letters, digits, dashes, dots. */
const namePattern = z.string().trim().min(4).max(56)
  .refine(v => (v.match(/\{n\}/g) ?? []).length === 1, "namePattern needs exactly one {n}")
  .refine(v => /^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(v.replace("{n}", "1")), "namePattern must give a valid VM name")

const sizes = {
  minSize: z.number().int().min(0).max(500),
  maxSize: z.number().int().min(1).max(500),
  spareCount: z.number().int().min(0).max(100),
  maxConcurrentPerNode: z.number().int().min(1).max(4),
}

/** Networks the desktops of a pool live in, as typed: checkDesktopNetworks reads them. */
const desktopNetworks = z.array(z.string().trim().max(64)).max(16)

/** The Active Directory the desktops join; null: an automatic Windows account on each. Whether the pool may take it is for poolDomain.ts. */
const domainId = z.string().min(1).max(64).nullable()

const poolFields = {
  name: z.string().trim().min(1).max(64),
  connectionId: z.string().min(1),
  vdcId: z.string().min(1).nullable().optional(),
  templateVmid: z.number().int().min(100),
  templateNode: z.string().min(1).max(64),
  namePattern,
  maxConcurrentPerNode: sizes.maxConcurrentPerNode.default(2),
  desktopNetworks: desktopNetworks.default([]),
  domainId: domainId.default(null),
  enabled: z.boolean().default(true),
}

/** What becomes of a session, in minutes: null is never, 0 is at once (poolRules.ts). */
const delay = z.number().int().min(RULE_LIMITS.min).max(RULE_LIMITS.max)
const sessionFields = {
  idleMinutes: delay.nullable(),
  signOutMinutes: z.union([z.literal(0), delay]).nullable(),
}
/** What only a pool of desktops has, beside its sizes. */
const desktopRules = { powerPolicy: z.enum(POWER_POLICIES), allowRestart: z.boolean() }
const appsRules = { appsSignOutMinutes: z.number().int().min(0).max(RULE_LIMITS.appsMax).nullable() }

/** Each with its value in a new pool, when it is not sent. */
const { persistent, apps } = NEW_POOL_RULES
const newDesktopRules = {
  idleMinutes: sessionFields.idleMinutes.default(persistent.idleMinutes),
  signOutMinutes: sessionFields.signOutMinutes.default(persistent.signOutMinutes),
  powerPolicy: desktopRules.powerPolicy.default(persistent.powerPolicy),
  allowRestart: desktopRules.allowRestart.default(persistent.allowRestart),
}
const newAppsRules = {
  idleMinutes: sessionFields.idleMinutes.default(apps.idleMinutes),
  signOutMinutes: sessionFields.signOutMinutes.default(apps.signOutMinutes),
  appsSignOutMinutes: appsRules.appsSignOutMinutes.default(apps.appsSignOutMinutes),
}

/** What may go in and out of a session, on both types (poolRules.ts). */
const redirections = { clipboardToDesktop: z.boolean(), clipboardFromDesktop: z.boolean(), filesToDesktop: z.boolean(), filesFromDesktop: z.boolean(), printing: z.boolean() }
const newRedirections = {
  clipboardToDesktop: redirections.clipboardToDesktop.default(NEW_POOL_REDIRECTIONS.clipboardToDesktop),
  clipboardFromDesktop: redirections.clipboardFromDesktop.default(NEW_POOL_REDIRECTIONS.clipboardFromDesktop),
  filesToDesktop: redirections.filesToDesktop.default(NEW_POOL_REDIRECTIONS.filesToDesktop),
  filesFromDesktop: redirections.filesFromDesktop.default(NEW_POOL_REDIRECTIONS.filesFromDesktop),
  printing: redirections.printing.default(NEW_POOL_REDIRECTIONS.printing),
}
/** What is written over a session, always in the same order. */
const watermark = z.array(z.enum(WATERMARK)).max(WATERMARK.length).transform(list => WATERMARK.filter(part => list.includes(part)))
const FILES_NEED_CLIPBOARD = { message: "files travel through the clipboard", path: ["filesToDesktop"] }

/** What only a pool of applications has. */
const appsFields = {
  serverCount: z.number().int().min(1).max(APPS_LIMITS.servers),
  sessionsPerServer: z.number().int().min(1).max(APPS_LIMITS.sessions),
  licenseServer: dnsName().toLowerCase().nullable(),
}

const desktopPoolSchema = z.object({
  type: z.literal("persistent"),
  ...poolFields,
  minSize: sizes.minSize,
  maxSize: sizes.maxSize,
  spareCount: sizes.spareCount,
  ...newDesktopRules,
  ...newRedirections,
  watermark: watermark.default([]),
}).strict().refine(v => v.minSize <= v.maxSize, { message: "minSize must not exceed maxSize", path: ["minSize"] }).refine(filesHaveClipboard, FILES_NEED_CLIPBOARD)

/** It needs a domain too: checkRdpPool says so, by its own code. */
const appsPoolSchema = z.object({
  type: z.literal("apps"),
  ...poolFields,
  ...appsFields,
  sessionsPerServer: appsFields.sessionsPerServer.default(APPS_LIMITS.defaultSessions),
  licenseServer: appsFields.licenseServer.default(null),
  ...newAppsRules,
  ...newRedirections,
  watermark: watermark.default([]),
}).strict().refine(filesHaveClipboard, FILES_NEED_CLIPBOARD)

/** A body without a type is a pool of desktops. */
export const poolCreateSchema = z.preprocess(
  v => (v && typeof v === "object" && !("type" in v) ? { ...v, type: "persistent" } : v),
  z.discriminatedUnion("type", [desktopPoolSchema, appsPoolSchema]),
)

/**
 * Type, connection, vDC, template and protocols are fixed once the pool exists:
 * one made before RDP offers nothing for good. Desktops land on the template's
 * node in lot 1 (no target node: nothing to authorise). The domain is fixed too
 * as soon as the pool has a desktop.
 */
export const poolPatchSchema = z.object({
  name: z.string().trim().min(1).max(64),
  namePattern,
  ...sizes,
  ...appsFields,
  ...sessionFields,
  ...desktopRules,
  ...appsRules,
  ...redirections,
  watermark,
  desktopNetworks,
  domainId,
  enabled: z.boolean(),
}).partial().strict()

const ONLY_DESKTOPS = ["minSize", "maxSize", "spareCount", "powerPolicy", "allowRestart"] as const
const ONLY_APPS = ["serverCount", "sessionsPerServer", "licenseServer", "appsSignOutMinutes"] as const

/** Does the change touch only what a pool of this type has? */
export function patchFitsPool(pool: Pick<VdiPool, "type">, patch: z.infer<typeof poolPatchSchema>): boolean {
  return (isApps(pool) ? ONLY_DESKTOPS : ONLY_APPS).every(k => patch[k] === undefined)
}

export type PoolCreate = z.infer<typeof poolCreateSchema>

const appFields = {
  name: z.string().trim().refine(isAppName, "not a name of 1 to 64 characters"),
  path: z.string().trim().refine(isProgramPath, "not a local program"),
  /** Empty: none. */
  args: z.string().trim().refine(isProgramArgs, "not arguments").transform(v => v || null).nullable(),
}

/** As the Start menu of a server gave them, or typed. `icon`: a data URI; one that cannot be read is no reason to refuse. */
export const appsCreateSchema = z.object({
  apps: z.array(z.object({
    ...appFields,
    args: appFields.args.default(null),
    identity: z.string().refine(isAppIdentity, "not an identity").nullable().default(null),
    icon: z.string().nullable().default(null),
  }).strict()).min(1).max(APPS_LIMITS.apps),
}).strict()

export const appPatchSchema = z.object({ ...appFields, enabled: z.boolean() }).partial().strict().refine(v => Object.keys(v).length > 0, "nothing to change")

/** A host name, for the certificate to be checked against: no address, whose last part is a number, and no port. */
const controller = dnsName().toLowerCase().refine(v => !/(^|\.)\d+$/.test(v), "a controller is given by its host name")

const caPem = z.string().trim().max(65_536).nullable().transform((v, ctx) => {
  if (!v) return null
  try {
    return normalizeCertificatePem(v)
  } catch {
    ctx.addIssue({ code: "custom", message: "not a PEM certificate" })
    return z.NEVER
  }
})

const computersOu = z.string().max(1024).refine(v => parseDn(v) !== null, "not a distinguished name").overwrite(v => parseDn(v)?.toString() ?? v)

const netbiosName = z.string().trim().regex(/^[^\\/:*?"<>|@.\s\u0000-\u001f]{1,15}$/)
/** Empty: keep the stored one. */
const bindPassword = z.string().max(256)

/** How to reach a domain. Whether the OU is one of the domain's is for lib/vdi/domains: a change may send one of the two only. */
const domainConnection = {
  dnsName: dnsName().toLowerCase(),
  controllers: z.array(controller).min(1).max(8).overwrite(names => [...new Set(names)]),
  caPem,
  // The library takes these words for another way to sign in.
  bindUser: z.string().trim().min(1).max(256).refine(v => !(SASL_MECHANISMS as readonly string[]).includes(v), "not an account"),
  computersOu,
}

const loans = z.array(z.string().min(1).max(64)).max(1000).overwrite(ids => [...new Set(ids)])

const domainFields = {
  name: z.string().trim().min(1).max(64),
  ...domainConnection,
  netbiosName,
  bindPassword,
}

export const domainCreateSchema = z.object({
  ...domainFields,
  caPem: caPem.default(null),
  bindPassword: bindPassword.min(1),
  tenantIds: loans.default([]),
}).strict()

/** The loans to add and to end, not the whole set: those somebody else has changed meanwhile stay. */
export const domainPatchSchema = z.object({ ...domainFields, lendTo: loans, withdrawFrom: loans }).partial().strict()

/** What the dialog holds, finished or not: what a trial does not need (name, tenants) is not looked at. */
export const domainTestSchema = z.object({
  ...domainConnection,
  id: z.string().min(1).max(64).nullish(),
  caPem: caPem.default(null),
  netbiosName: netbiosName.or(z.literal("")).default(""),
  bindPassword: bindPassword.default(""),
})

export type DomainCreate = z.infer<typeof domainCreateSchema>
export type DomainPatch = z.infer<typeof domainPatchSchema>
export type DomainTest = z.infer<typeof domainTestSchema>

export type ScopeCheck = { ok: true; vdcId: string | null } | { ok: false; code: string; status: number }

/** May `user` build anything on this connection, and vDC for a tenant that rents one? `vdcPool`: the PVE pool its VMs are in, null for a whole connection. */
export async function checkConnectionScope(
  user: VdiUser,
  input: Pick<PoolCreate, "connectionId" | "vdcId">,
): Promise<{ ok: true; vdcId: string | null; vdcPool: string | null } | { ok: false; code: string; status: number }> {
  const tenant = user.tenantId === DEFAULT_TENANT_ID
    ? null
    : await prisma.tenant.findUnique({ where: { id: user.tenantId }, select: { operatingModel: true } })

  if (tenant?.operatingModel === "iaas") {
    if (!input.vdcId) return { ok: false, code: "vdc_required", status: 400 }
    const vdc = await prisma.vdc.findFirst({ where: { id: input.vdcId, tenantId: user.tenantId }, select: { id: true, connectionId: true, pvePoolName: true } })
    if (!vdc || vdc.connectionId !== input.connectionId) return { ok: false, code: "not_found", status: 404 }
    return { ok: true, vdcId: vdc.id, vdcPool: vdc.pvePoolName }
  }
  if (input.vdcId) return { ok: false, code: "not_found", status: 404 }
  const conn = await prisma.connection.findFirst({ where: { id: input.connectionId, tenantId: user.tenantId, type: "pve" }, select: { id: true } })
  return conn ? { ok: true, vdcId: null, vdcPool: null } : { ok: false, code: "not_found", status: 404 }
}

/**
 * May `user` build a pool on this connection, vDC and template? `guests` is
 * the inventory of the connection (null when it cannot be read).
 */
export async function checkPoolScope(
  user: VdiUser,
  input: Pick<PoolCreate, "connectionId" | "vdcId" | "templateVmid" | "templateNode">,
  guests: Map<number, ReconcilerGuest> | null,
): Promise<ScopeCheck> {
  const scope = await checkConnectionScope(user, input)
  if (scope.ok === false) return scope
  const { vdcId, vdcPool } = scope

  if (!guests) return { ok: false, code: "inventory_unavailable", status: 503 }
  const tpl = guests.get(input.templateVmid)
  if (!tpl || !tpl.template || tpl.node !== input.templateNode || (vdcPool !== null && tpl.pool !== vdcPool)) {
    return { ok: false, code: "template_not_found", status: 404 }
  }
  if (tpl.type && tpl.type !== "qemu") return { ok: false, code: "template_not_qemu", status: 400 }

  return { ok: true, vdcId }
}

/** May the pool, as it would be stored, declare these networks? Returns them normalised. That there are some is for checkRdpPool to say. */
export async function checkDesktopNetworks(
  pool: Pick<VdiPool, "tenantId" | "vdcId" | "desktopNetworks">,
): Promise<{ ok: true; networks: string[] } | { ok: false; code: string; status: number }> {
  const check = await checkPoolNetworks({ networks: pool.desktopNetworks, vdcId: pool.vdcId, tenantId: pool.tenantId })
  if (check.ok === false) return { ok: false, code: check.code, status: check.code === "inventory_unavailable" ? 503 : 400 }
  return check
}

/** The RDP rules a change calls for; all of them for a new pool. */
export type RdpRuleChanges = { networks: boolean; template: boolean; names: boolean }

export function rdpRuleChanges(
  stored: Pick<VdiPool, "desktopNetworks" | "namePattern" | "maxSize" | "domainId">,
  patch: Partial<Pick<VdiPool, "desktopNetworks" | "namePattern" | "maxSize" | "domainId">>,
): RdpRuleChanges {
  // By value: the pool form sends the fields it did not touch too.
  const differs = (a: string[] | undefined, b: string[]) => a !== undefined && [...new Set(a)].sort().join() !== [...new Set(b)].sort().join()
  // A raised size clones more desktops into the networks: as much as a new pool.
  // Another domain is for desktops still to be made: all of them.
  const whole = patch.maxSize !== undefined && patch.maxSize > stored.maxSize
    || (patch.domainId !== undefined && patch.domainId !== stored.domainId)
  return {
    networks: whole || differs(patch.desktopNetworks?.map(n => normalizeNetwork(n) ?? n), stored.desktopNetworks),
    template: whole,
    names: whole || (patch.namePattern !== undefined && patch.namePattern !== stored.namePattern) || (patch.maxSize !== undefined && patch.maxSize !== stored.maxSize),
  }
}

/**
 * What a pool that offers RDP needs, as it would be stored (one made before RDP,
 * which offers nothing, needs none of it): networks, inside those the provider
 * allowed its tenant, a Windows or Linux template (Windows only, with a domain)
 * and names Windows takes. Only what `changes` touches is looked at, so a pool
 * these rules would refuse today can still be renamed or paused. To be called
 * before checkDesktopNetworks: a tenant hears of its list before anything is
 * compared with addresses.
 */
export async function checkRdpPool(
  pool: Pick<VdiPool, "type" | "tenantId" | "connectionId" | "templateVmid" | "templateNode" | "protocols" | "desktopNetworks" | "namePattern" | "maxSize" | "domainId">,
  changes: RdpRuleChanges,
): Promise<{ ok: true } | { ok: false; code: string; status: number }> {
  const refuse = (code: string) => ({ ok: false as const, code, status: 400 })
  if (!pool.protocols.includes("rdp")) return { ok: true }
  // Its servers are shared by the accounts of a domain: always asked, whatever changes.
  if (isApps(pool) && !pool.domainId) return refuse("domain_required")

  if (changes.networks) {
    const allowed = pool.tenantId === DEFAULT_TENANT_ID ? null : await tenantNetworks(pool.tenantId)
    if (allowed?.length === 0) return refuse("tenant_networks_missing")
    if (pool.desktopNetworks.length === 0) return refuse("networks_required")
    if (allowed) {
      const networks = pool.desktopNetworks.map(normalizeNetwork)
      if (networks.some(n => n === null)) return refuse("network_invalid")
      if (!networks.every(n => allowed.some(a => networkContains(a, n!)))) return refuse("network_not_allowed")
    }
  }

  if (changes.template) {
    // A read that failed a moment ago says nothing of the template: ask again.
    const { type } = await templateOs(pool, { retryFailed: true })
    if (pool.domainId && type !== "windows") return refuse("rdp_domain_windows_template")
    if (type === "other") return refuse("rdp_template_os")
  }

  if (changes.names && !WINDOWS_NAME.test(pool.namePattern.replace("{n}", String(pool.maxSize)))) {
    return refuse("rdp_name_pattern")
  }
  return { ok: true }
}

/** What a saved pool deserves a second look for. Portals are the provider's: a tenant hears nothing of them. */
export async function poolWarnings(user: VdiUser, networks: string[]): Promise<string[]> {
  if (user.tenantId !== DEFAULT_TENANT_ID || networks.length === 0) return []
  const portals = await prisma.vdiPortal.findMany({ select: { allowedCidrs: true } })
  const sources = portals.flatMap(p => p.allowedCidrs)
  const overlap = networks.some(n => sources.some(s => networkContains(n, s) || networkContains(s, n)))
  return overlap ? ["overlaps_portal_sources"] : []
}

type DesktopRow = {
  id: string; poolId: string; vmid: number; node: string; name: string; state: string
  assignedVdiUserId: string | null; lastSessionEndAt: Date | null; error: string | null; createdAt: Date
  prepStep: string | null; rdpCertFingerprint: string | null; windowsAccount: string | null
} & Pick<VdiDesktop, "maintenanceAt" | "updateId" | "ruleError" | "rdpSourcesError" | "serverSeenAt" | "serverInfo" | "updatedAt">

/** `pool`: the one of the desktop, for what an administrator sees. In one with a domain the account is shown; an automatic one never is. */
export function desktopView(d: DesktopRow, guests: Map<number, ReconcilerGuest> | null, vdiUsers?: Map<string, { email: string; displayName: string | null; realmName?: string; realmKind?: "ldap" | "oidc" }>, pool?: Pick<VdiPool, "type" | "domainId">) {
  const vdiUser = d.assignedVdiUserId ? vdiUsers?.get(d.assignedVdiUserId) : undefined
  const guest = guests?.get(d.vmid)
  return {
    id: d.id,
    poolId: d.poolId,
    vmid: d.vmid,
    node: d.node,
    name: d.name,
    state: d.state,
    power: guest?.status ?? "unknown",
    // Figures of the inventory cache: cpu is a fraction of maxcpu (0..1), memory in bytes.
    cpu: guest?.cpu ?? null,
    maxcpu: guest?.maxcpu ?? null,
    mem: guest?.mem ?? null,
    maxmem: guest?.maxmem ?? null,
    assignedVdiUserId: d.assignedVdiUserId,
    assignedVdiUser: vdiUser ? { email: vdiUser.email, name: vdiUser.displayName, realmName: vdiUser.realmName ?? null, realmKind: vdiUser.realmKind ?? null } : null,
    /** Account of the domain let into the desktop for its user. */
    domainAccount: pool && pool.domainId !== null ? d.windowsAccount : null,
    lastSessionEndAt: d.lastSessionEndAt,
    error: d.error,
    /** Where its preparation for RDP is: boot, configure, join, verify, then stop, or role for a server of applications; null outside of it. */
    prepStep: d.prepStep,
    /** Why the rules of its pool are not applied to it; null when they are. */
    ruleError: d.ruleError,
    /** Why it still lets in to Remote Desktop others than the portals; null when it does not, or when that is not asked for. */
    sourcesError: sourcesError(d.rdpSourcesError),
    /** Prepared before its first user: only such a desktop can be opened over RDP, and not while it is in error. */
    rdpReady: d.state !== "error" && isPrepared(d),
    /** Server of applications: how it stood at its last look, when that was, and when its row last changed, for one never seen. Null for a desktop. */
    server: pool && isApps(pool) ? { maintenance: d.maintenanceAt !== null, updating: d.updateId !== null, seenAt: d.serverSeenAt?.toISOString() ?? null, changedAt: d.updatedAt.toISOString(), info: storedInfo(d) } : null,
    createdAt: d.createdAt,
  }
}

/** Client address of the request, as the reverse proxy reports it. */
export function clientIp(req: Request): string | null {
  const fwd = req.headers.get("x-forwarded-for")
  if (fwd) return fwd.split(",")[0].trim().slice(0, 64) || null
  return req.headers.get("x-real-ip")?.slice(0, 64) ?? null
}

/**
 * An enabled VdiUser of `tenantId`, or null (never says whether it exists in
 * another tenant, nor whether it is disabled).
 */
export async function tenantVdiUser(vdiUserId: string, tenantId: string) {
  const vdiUser = await prisma.vdiUser.findFirst({
    where: { id: vdiUserId, tenantId, disabled: false, realm: { enabled: true } },
    select: { id: true, email: true, displayName: true, subject: true },
  })
  return vdiUser
}
