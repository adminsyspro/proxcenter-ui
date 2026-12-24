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
import type { VdiPool } from "@prisma/client"
import { z } from "zod"

import { prisma } from "@/lib/db/prisma"
import { DEFAULT_TENANT_ID } from "@/lib/tenant"

import type { VdiUser } from "./guard"
import { checkPoolNetworks, networkContains } from "./networks"
import type { ReconcilerGuest } from "./reconciler"
import { templateOs } from "./templateOs"

export const VDI_PROTOCOLS = ["novnc", "spice", "ssh"] as const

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

/** Port of the SSH daemon of the desktops of a pool. */
const sshPort = z.number().int().min(1).max(65535)

/** Networks the desktops of a pool live in, as typed: checkPoolSsh reads them. */
const desktopNetworks = z.array(z.string().trim().max(64)).max(16)

export const poolCreateSchema = z.object({
  name: z.string().trim().min(1).max(64),
  connectionId: z.string().min(1),
  vdcId: z.string().min(1).nullable().optional(),
  templateVmid: z.number().int().min(100),
  templateNode: z.string().min(1).max(64),
  namePattern,
  ...sizes,
  maxConcurrentPerNode: sizes.maxConcurrentPerNode.default(2),
  protocols: z.array(z.enum(VDI_PROTOCOLS)).min(1).max(3),
  sshPort: sshPort.default(22),
  desktopNetworks: desktopNetworks.default([]),
  enabled: z.boolean().default(true),
}).strict().refine(v => v.minSize <= v.maxSize, { message: "minSize must not exceed maxSize", path: ["minSize"] })

/**
 * Connection, vDC and template are fixed once the pool exists. Desktops land
 * on the template's node in lot 1 (no target node: nothing to authorise).
 */
export const poolPatchSchema = z.object({
  name: z.string().trim().min(1).max(64),
  namePattern,
  ...sizes,
  protocols: z.array(z.enum(VDI_PROTOCOLS)).min(1).max(3),
  sshPort,
  desktopNetworks,
  enabled: z.boolean(),
}).partial().strict()

export type PoolCreate = z.infer<typeof poolCreateSchema>

export type ScopeCheck = { ok: true; vdcId: string | null } | { ok: false; code: string; status: number }

/**
 * May `user` build a pool on this connection, vDC and template? `guests` is
 * the inventory of the connection (null when it cannot be read).
 */
export async function checkPoolScope(
  user: VdiUser,
  input: Pick<PoolCreate, "connectionId" | "vdcId" | "templateVmid" | "templateNode" | "protocols">,
  guests: Map<number, ReconcilerGuest> | null,
): Promise<ScopeCheck> {
  let vdcPool: string | null = null
  let vdcId: string | null = null

  const tenant = user.tenantId === DEFAULT_TENANT_ID
    ? null
    : await prisma.tenant.findUnique({ where: { id: user.tenantId }, select: { operatingModel: true } })

  if (tenant?.operatingModel === "iaas") {
    if (!input.vdcId) return { ok: false, code: "vdc_required", status: 400 }
    const vdc = await prisma.vdc.findFirst({ where: { id: input.vdcId, tenantId: user.tenantId }, select: { id: true, connectionId: true, pvePoolName: true } })
    if (!vdc || vdc.connectionId !== input.connectionId) return { ok: false, code: "not_found", status: 404 }
    vdcPool = vdc.pvePoolName
    vdcId = vdc.id
  } else {
    if (input.vdcId) return { ok: false, code: "not_found", status: 404 }
    const conn = await prisma.connection.findFirst({ where: { id: input.connectionId, tenantId: user.tenantId, type: "pve" }, select: { id: true } })
    if (!conn) return { ok: false, code: "not_found", status: 404 }
  }

  if (!guests) return { ok: false, code: "inventory_unavailable", status: 503 }
  const tpl = guests.get(input.templateVmid)
  if (!tpl || !tpl.template || tpl.node !== input.templateNode || (vdcPool !== null && tpl.pool !== vdcPool)) {
    return { ok: false, code: "template_not_found", status: 404 }
  }
  if (tpl.type && tpl.type !== "qemu") return { ok: false, code: "template_not_qemu", status: 400 }

  return { ok: true, vdcId }
}

type PoolSsh = Pick<VdiPool, "tenantId" | "vdcId" | "connectionId" | "templateVmid" | "templateNode" | "protocols" | "desktopNetworks">

/**
 * May the pool, as it would be stored, offer SSH on these networks? Without
 * SSH, networks are optional but still checked. Returns them normalised.
 */
export async function checkPoolSsh(pool: PoolSsh): Promise<{ ok: true; networks: string[] } | { ok: false; code: string; status: number }> {
  const ssh = pool.protocols.includes("ssh")
  if (!ssh && pool.desktopNetworks.length === 0) return { ok: true, networks: [] }
  // Best effort: `templateOs` answers "other" when Proxmox cannot be read. The host key step catches the rest.
  if (ssh && (await templateOs(pool)).type === "windows") return { ok: false, code: "ssh_windows_template", status: 400 }
  const check = await checkPoolNetworks({ networks: pool.desktopNetworks, vdcId: pool.vdcId, tenantId: pool.tenantId })
  if (check.ok === false) return { ok: false, code: check.code, status: check.code === "inventory_unavailable" ? 503 : 400 }
  return check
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
  sshHostKeySource: string | null; hostKeyStep: string | null
}

export function desktopView(d: DesktopRow, guests: Map<number, ReconcilerGuest> | null, vdiUsers?: Map<string, { email: string; displayName: string | null; realmName?: string; realmKind?: "ldap" | "oidc" }>) {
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
    lastSessionEndAt: d.lastSessionEndAt,
    // Where the pinned SSH host key comes from, and the step that is reading it: never the key itself.
    sshHostKeySource: d.sshHostKeySource,
    hostKeyStep: d.hostKeyStep,
    error: d.error,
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
    select: { id: true, email: true, displayName: true },
  })
  return vdiUser
}
