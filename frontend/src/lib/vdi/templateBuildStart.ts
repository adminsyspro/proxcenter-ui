/**
 * The start of a template build (roadmap#285): what the admin routes accept, the
 * checks of the source VM, and the clone. The reconciler does all the rest
 * (templateBuild.ts).
 *
 * Everything is asked to Proxmox itself: the inventory cache is late, and a VMID
 * may have changed hands, which would copy the disk of another tenant.
 */
import { randomUUID } from "node:crypto"

import type { Prisma, VdiTemplateBuild } from "@prisma/client"
import { z } from "zod"

import { isConnectionNotFoundError, type getConnectionById } from "@/lib/connections/getConnection"
import { prisma } from "@/lib/db/prisma"
import { cloneGuestCore } from "@/lib/guests/cloneCore"
import { pveFetch } from "@/lib/proxmox/client"
import { getTenantInfrastructureScope } from "@/lib/tenant/infraScope"
import { DATA_DISK_KEY_RE, parseDriveString } from "@/lib/vdc/drives"
import { writableStoragesFor } from "@/lib/vdc/scope"

import { checkConnectionScope } from "./api"
import type { VdiUser } from "./guard"
import { logVdiFailure } from "./log"
import { vmidAllocator } from "./reconcilerRuntime"
import type { VmOwner } from "./templateBuild"
import { agentEnabled, copyNotes, type VmConfig } from "./templateBuildCopy"
import { answeredStatus, clusterVms, onConnection, vmConfig, vmStatus, type VmRow } from "./templateBuildPve"
import { osFromPveType } from "./templateOs"

export const buildCreateSchema = z.object({
  connectionId: z.string().min(1),
  vdcId: z.string().min(1).nullable().optional(),
  sourceVmid: z.number().int().min(100),
  sourceNode: z.string().min(1).max(64),
  /** A VM name Proxmox accepts. */
  name: z.string().trim().max(63).regex(/^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/),
  storage: z.string().regex(/^[A-Za-z][A-Za-z0-9._-]*$/).max(100).optional(),
}).strict()

export type BuildCreate = z.infer<typeof buildCreateSchema>

/** Never the row itself: a tenant has no use for its task, nor for who asked. */
export const buildView = (b: VdiTemplateBuild) => ({
  id: b.id,
  connectionId: b.connectionId,
  vdcId: b.vdcId,
  sourceVmid: b.sourceVmid,
  sourceNode: b.sourceNode,
  vmid: b.vmid,
  node: b.node,
  name: b.name,
  step: b.step,
  stepAt: b.stepAt,
  error: b.error,
  errorDetail: b.errorDetail,
  createdAt: b.createdAt,
})

type Refusal = { ok: false; code: string; status: number; violations?: string[] }
const refuse = (code: string, status: number): Refusal => ({ ok: false, code, status })

/** Storages that hold no template: Proxmox could copy to them, and fail at the very end. */
const NO_TEMPLATE = new Set(["lvm", "iscsi", "iscsidirect"])
const VMID_ATTEMPTS = 3

type Conn = Awaited<ReturnType<typeof getConnectionById>>

function checkSource(source: VmRow, config: VmConfig): Refusal | null {
  if (source.template || Number(config.template) === 1) return refuse("source_is_template", 400)
  // Another system can only be told once the copy has started: the one that is declared is refused right away.
  if (osFromPveType(String(config.ostype ?? "")).type === "linux") return refuse("source_not_windows", 400)
  return agentEnabled(config.agent) ? null : refuse("source_no_agent", 400)
}

/** The storage the copy goes to, or those of the disks of the source, which it then keeps. */
async function checkStorage(conn: Conn, user: VdiUser, input: BuildCreate, vdcId: string | null, config: VmConfig): Promise<Refusal | null> {
  if (input.storage && vdcId) {
    const infra = await getTenantInfrastructureScope(user.tenantId, { ignoreVdcContext: true })
    if (infra.kind !== "iaas" || !infra.vdcScope || !writableStoragesFor(infra.vdcScope, input.connectionId).has(input.storage)) return refuse("storage_not_allowed", 403)
  }
  const list = await pveFetch<Array<{ storage: string; type?: string; content?: string }>>(conn, `/nodes/${encodeURIComponent(input.sourceNode)}/storage`)
  const known = new Map((Array.isArray(list) ? list : []).map(s => [s.storage, s]))
  if (input.storage && !known.get(input.storage)?.content?.split(",").includes("images")) return refuse("storage_not_allowed", 403)
  const targets = input.storage ? [input.storage] : Object.entries(config).filter(([k]) => DATA_DISK_KEY_RE.test(k) || /^(efidisk|tpmstate)\d+$/.test(k)).flatMap(([, v]) => {
    const drive = parseDriveString(String(v))
    return drive.ok && !drive.drive.isCdrom && drive.drive.storage ? [drive.drive.storage] : []
  })
  return targets.some(t => NO_TEMPLATE.has(known.get(t)?.type ?? "")) ? refuse("storage_no_template", 400) : null
}

/** Names already in use, among what the tenant may see: another tenant's are not told. */
async function nameTaken(user: VdiUser, input: BuildCreate, vdcPool: string | null, vms: VmRow[]): Promise<boolean> {
  const name = input.name.toLowerCase()
  if (vms.some(v => (vdcPool === null || v.pool === vdcPool) && v.name.toLowerCase() === name)) return true
  const builds = await prisma.vdiTemplateBuild.findMany({
    where: { connectionId: input.connectionId, step: { notIn: ["done", "error"] }, ...(vdcPool !== null && { tenantId: user.tenantId }) }, select: { name: true },
  })
  return builds.some(b => b.name.toLowerCase() === name)
}

/** Did Proxmox itself refuse? A gateway in front of it, or the node it asked for us, may only have lost the answer. */
function refusedByProxmox(e: unknown): boolean {
  const status = answeredStatus(e)
  return status !== undefined && status >= 400 && status < 595 && ![502, 503, 504].includes(status)
}

/**
 * Copies the VM and records the build. The row comes first, with the VMID the
 * copy will have, so that a copy whose answer is lost, or that outlives this
 * process, is still found by the reconciler.
 */
export async function startBuild(user: VdiUser, input: BuildCreate, now: () => Date = () => new Date()): Promise<Refusal | { ok: true; build: VdiTemplateBuild }> {
  const scope = await checkConnectionScope(user, input)
  if (scope.ok === false) return scope
  const { vdcId, vdcPool } = scope
  const owner: VmOwner = { connectionId: input.connectionId, tenantId: user.tenantId }

  return onConnection(owner, async conn => {
    let vms: VmRow[]
    let config: VmConfig
    try {
      vms = await clusterVms(conn)
      const source = vms.find(v => v.vmid === input.sourceVmid)
      if (!source || source.node !== input.sourceNode || (vdcPool !== null && source.pool !== vdcPool)) return refuse("not_found", 404)
      if (source.type !== "qemu") return refuse("source_not_qemu", 400)
      const beingBuilt = await prisma.vdiTemplateBuild.count({ where: { connectionId: input.connectionId, vmid: input.sourceVmid, step: { not: "done" } } })
      if (beingBuilt > 0) return refuse("source_is_template", 400)
      config = await vmConfig(conn, source.node, source.vmid)
      const refusal = checkSource(source, config)
      if (refusal) return refusal
      if ((await vmStatus(conn, source.node, source.vmid)) !== "stopped") return refuse("source_running", 409)
      const storage = await checkStorage(conn, user, input, vdcId, config)
      if (storage) return storage
    } catch (e) {
      logVdiFailure(`template build from VM ${input.sourceVmid}, checks`, e)
      return refuse("inventory_unavailable", 503)
    }
    if (await nameTaken(user, input, vdcPool, vms)) return refuse("name_taken", 409)
    return copySource(conn, user, owner, input, vdcId, config, vms, now)
  }).catch(e => {
    // A vDC that was turned off gives no access to its connection any more.
    if (isConnectionNotFoundError(e)) return refuse("not_found", 404)
    throw e
  })
}

async function copySource(conn: Conn, user: VdiUser, owner: VmOwner, input: BuildCreate, vdcId: string | null, source: VmConfig, vms: VmRow[], now: () => Date): Promise<Refusal | { ok: true; build: VdiTemplateBuild }> {
  const taken = new Set([
    ...vms.map(v => v.vmid),
    ...(await prisma.vdiDesktop.findMany({ select: { vmid: true } })).map(d => d.vmid),
    ...(await prisma.vdiTemplateBuild.findMany({ where: { step: { not: "done" } }, select: { vmid: true } })).flatMap(b => b.vmid ?? []),
  ])
  const nextVmid = vmidAllocator()
  const id = randomUUID()
  const forget = async (refusal: Refusal) => {
    await prisma.vdiTemplateBuild.deleteMany({ where: { id } })
    return refusal
  }

  for (let attempt = 1; ; attempt++) {
    let vmid: number | null
    try {
      vmid = await nextVmid(owner, taken)
    } catch (e) {
      logVdiFailure(`template build ${id}, no VMID`, e)
      return forget(refuse("vmid_scan_failed", 503))
    }
    if (vmid === null) return forget(refuse("vmid_range_full", 409))
    const at = now()
    const data = { tenantId: user.tenantId, vdcId, connectionId: input.connectionId, sourceVmid: input.sourceVmid, sourceNode: input.sourceNode, vmid, node: input.sourceNode, name: input.name, step: "copy", stepAt: at, createdBy: user.id, createdAt: at }
    await prisma.vdiTemplateBuild.upsert({ where: { id }, create: { id, ...data }, update: { vmid } })

    let upid = ""
    try {
      // Started since the checks: Proxmox would copy its disks while it writes to them.
      if ((await vmStatus(conn, input.sourceNode, input.sourceVmid)) !== "stopped") return await forget(refuse("source_running", 409))
      const core = await cloneGuestCore({
        conn, connectionId: input.connectionId, type: "qemu", node: input.sourceNode, vmid: String(input.sourceVmid), tenantId: user.tenantId,
        body: { newid: vmid, name: input.name, full: true, description: copyNotes(id, source.description), ...(input.storage && { storage: input.storage }) },
        defer: fn => { void fn().catch(e => logVdiFailure(`template build ${id}, work after the clone`, e)) },
      })
      if (core.ok === false) return await forget(await cloneRefusal(core.response))
      upid = core.upid
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e)
      if (/already exists/i.test(text) && attempt < VMID_ATTEMPTS) {
        taken.add(vmid)
        continue
      }
      logVdiFailure(`template build ${id}, clone of VM ${input.sourceVmid}`, e)
      if (refusedByProxmox(e)) return forget(refuse("clone_refused", 502))
      // It may be under way: the reconciler finds out.
    }
    return { ok: true, build: await recorded({ id, ...data }, upid) }
  }
}

/** Whatever its step is by now. A row deleted and forgotten meanwhile comes back, so that its VM is destroyed. */
function recorded(data: Prisma.VdiTemplateBuildUncheckedCreateInput, upid: string): Promise<VdiTemplateBuild> {
  return prisma.vdiTemplateBuild.upsert({ where: { id: data.id }, update: upid ? { upid } : {}, create: { ...data, step: "deleting", upid: upid || null } })
}

/** The tenant hears its own quota figures; any other refusal is a code, its text in the log. */
async function cloneRefusal(response: Response): Promise<Refusal> {
  const body = await response.json().catch(() => ({}))
  if (body?.error === "Quota exceeded") return { ...refuse("quota_exceeded", 409), violations: Array.isArray(body.violations) ? body.violations.map(String) : [] }
  logVdiFailure("template build, clone refused", new Error(String(body?.error ?? response.status)))
  return refuse("clone_refused", response.status)
}
