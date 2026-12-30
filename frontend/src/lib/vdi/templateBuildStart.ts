/**
 * The start of a template build (roadmap#285): what the admin routes accept, the
 * checks of the source VM, and the clone. The reconciler does all the rest
 * (templateBuild.ts).
 *
 * Everything is asked to Proxmox itself: the inventory cache is late, and a VMID
 * may have changed hands, which would copy the disk of another tenant.
 */
import { randomUUID } from "node:crypto"

import { Prisma, type VdiTemplateBuild } from "@prisma/client"
import { z } from "zod"

import { isConnectionNotFoundError, type getConnectionById } from "@/lib/connections/getConnection"
import { parseSize } from "@/lib/changes/describe"
import { hasPrivilegeAt, type PvePermissions } from "@/lib/connections/check/privilegeMap"
import { prisma } from "@/lib/db/prisma"
import { cloneGuestCore } from "@/lib/guests/cloneCore"
import { evaluateTargetSpace, gib } from "@/lib/migration/warm/target-space"
import { pveFetch } from "@/lib/proxmox/client"
import { getTenantInfrastructureScope } from "@/lib/tenant/infraScope"
import { DATA_DISK_KEY_RE, parseDriveString } from "@/lib/vdc/drives"
import { checkVdcQuota, type QuotaOperation } from "@/lib/vdc/quota"
import { writableStoragesFor } from "@/lib/vdc/scope"

import { checkConnectionScope } from "./api"
import { isApps } from "./appsPool"
import { hadAccount, HELD_STATES } from "./assign"
import type { VdiUser } from "./guard"
import { reachesHost } from "./hostAccess"
import { logVdiFailure } from "./log"
import { vmidAllocator } from "./reconcilerRuntime"
import type { VmOwner } from "./templateBuild"
import { agentEnabled, copyNotes, type VmConfig } from "./templateBuildCopy"
import { answeredStatus, clusterVms, onConnection, vmConfig, vmStatus, type VmRow } from "./templateBuildPve"
import { dropBuild } from "./templateDrop"
import { osFromPveType } from "./templateOs"
import { configChange, hasNumaLayout, settingsAfter, settingsOf } from "./templateSettings"

export const buildCreateSchema = z.object({
  connectionId: z.string().min(1),
  vdcId: z.string().min(1).nullable().optional(),
  sourceVmid: z.number().int().min(100),
  sourceNode: z.string().min(1).max(64),
  /** A VM name Proxmox accepts. */
  name: z.string().trim().max(63).regex(/^[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/),
  storage: z.string().regex(/^[A-Za-z][A-Za-z0-9._-]*$/).max(100).optional(),
  note: z.string().trim().max(200).optional(),
}).strict()

export type BuildCreate = z.infer<typeof buildCreateSchema>
/** The version it makes of a template that exists. Without it, the build is the first one of a new template. */
export type BuildInput = BuildCreate & { of?: { templateId: string; version: number; system: string | null }; cores?: number; memoryMb?: number }

/** Never the row itself: a tenant has no use for its task, nor for who asked. */
export const buildView = (b: VdiTemplateBuild) => ({
  id: b.id,
  templateId: b.templateId,
  version: b.version,
  connectionId: b.connectionId,
  vdcId: b.vdcId,
  sourceVmid: b.sourceVmid,
  sourceNode: b.sourceNode,
  vmid: b.vmid,
  node: b.node,
  name: b.name,
  note: b.note,
  system: b.system,
  systemName: b.systemName,
  finishedAt: b.finishedAt,
  step: b.step,
  stepAt: b.stepAt,
  error: b.error,
  errorDetail: b.errorDetail,
  createdAt: b.createdAt,
})

export type Refusal = { ok: false; code: string; status: number; violations?: string[] }
export const refuse = (code: string, status: number): Refusal => ({ ok: false, code, status })

/** Storages that hold no template: Proxmox could copy to them, and fail at the very end. */
const NO_TEMPLATE = new Set(["lvm", "iscsi", "iscsidirect"])
const VMID_ATTEMPTS = 3

type Conn = Awaited<ReturnType<typeof getConnectionById>>

/** The system Proxmox declares, read from the source itself: the caller is never asked. */
const systemOf = (config: VmConfig) => osFromPveType(String(config.ostype ?? "")).type

/**
 * Is the source a desktop that somebody has, or had? Their files would be on
 * every desktop made from the template. One being destroyed is refused too: once
 * released, it no longer says who had it. So is any server of applications: many
 * people sign in to one, and the traces of an account can be deleted.
 *
 * A desktop of another tenant is not found, as a VM out of reach, used or not:
 * two answers would tell which of them have a user. The VMID is enough, whatever
 * the name of the VM is by now: better one refusal too many.
 */
async function checkDesktop(user: VdiUser, input: BuildCreate): Promise<Refusal | null> {
  const desktops = await prisma.vdiDesktop.findMany({
    where: { vmid: input.sourceVmid, pool: { connectionId: input.connectionId } },
    include: { pool: { select: { tenantId: true, type: true } }, _count: { select: { sessions: true } } },
  })
  const theirs = desktops.find(d => d.pool.tenantId !== user.tenantId)
  if (theirs) {
    console.warn(`[vdi] template build from VM ${input.sourceVmid} on connection ${input.connectionId} refused: it is desktop ${theirs.id} of another tenant`)
    return refuse("not_found", 404)
  }
  const used = desktops.some(d => isApps(d.pool) || d.state === "deleting" || HELD_STATES.includes(d.state) || d.assignedVdiUserId !== null
    || hadAccount(d) || d.lastSessionEndAt !== null || d._count.sessions > 0)
  return used ? refuse("source_is_desktop", 409) : null
}

function checkSource(source: VmRow, config: VmConfig): Refusal | null {
  if (source.template || Number(config.template) === 1) return refuse("source_is_template", 400)
  // What the VM really runs can only be told once the copy has started.
  if (systemOf(config) === "other") return refuse("source_unsupported_system", 400)
  if (reachesHost(config)) return refuse("source_host_access", 400)
  return agentEnabled(config.agent) ? null : refuse("source_no_agent", 400)
}

/** Of the system of the other versions, and with a size its config lets us give it. Which Windows it is, the copy will tell. */
function checkVersion({ of, cores, memoryMb }: BuildInput, config: VmConfig): Refusal | null {
  if (of?.system && (of.system === "linux") !== (systemOf(config) === "linux")) return refuse("version_other_system", 400)
  const { cores: c, memory } = configChange(config, { cores, memoryMb })
  return (c || memory) && hasNumaLayout(config) ? refuse("template_numa_layout", 409) : null
}

/** The clone counts the size of its source: one that is given more is checked whole. */
async function checkSize({ connectionId, cores, memoryMb }: BuildInput, vdcId: string | null, vdcPool: string | null, config: VmConfig): Promise<Refusal | null> {
  const [before, after] = [settingsOf(config), settingsAfter(config, configChange(config, { cores, memoryMb }))]
  if (after.cores <= before.cores && after.memoryMb <= before.memoryMb) return null
  return checkQuota({ connectionId, vdcId }, vdcPool, { type: "create", addVcpus: after.cores, addRamMb: after.memoryMb, addVms: 1 })
}

/** Null too outside a vDC. */
export async function checkQuota({ connectionId, vdcId }: Pick<VdiTemplateBuild, "connectionId" | "vdcId">, vdcPool: string | null, more: QuotaOperation): Promise<Refusal | null> {
  if (!vdcId || vdcPool === null) return null
  const quota = await prisma.vdcQuota.findUnique({
    where: { vdcId }, select: { maxVcpus: true, maxRamMb: true, maxStorageMb: true, maxVms: true, maxSnapshots: true, maxBackups: true },
  })
  const check = await checkVdcQuota(connectionId, vdcPool, quota, more)
  return check.allowed ? null : { ...refuse("quota_exceeded", 409), violations: check.violations }
}

/**
 * May our token see the tasks of others on the node? Without `Sys.Audit` Proxmox
 * lists its own only, and says nothing of the rest: a copy that somebody starts
 * by hand after its seal would become a template. The node is asked for by its
 * path: the whole list leaves out one where every right was taken back.
 */
async function seesTasks(conn: Conn, node: string): Promise<boolean> {
  const path = `/nodes/${node}`
  const held = await pveFetch<PvePermissions>(conn, `/access/permissions?${new URLSearchParams({ path })}`)
  if (!held || typeof held !== "object" || Array.isArray(held)) throw new Error(`no privileges in what Proxmox answers for ${path}`)
  return hasPrivilegeAt(held, path, "Sys.Audit")
}

type StorageRow = { storage: string; type?: string; content?: string; avail?: number; total?: number }

async function storagesOf(conn: Conn, node: string): Promise<Map<string, StorageRow>> {
  const list = await pveFetch<StorageRow[]>(conn, `/nodes/${encodeURIComponent(node)}/storage`)
  return new Map((Array.isArray(list) ? list : []).map(s => [s.storage, s]))
}

/** The full size of what is copied to each storage: the one that is asked for, or that of each disk, which its copy then keeps. */
function sizesByStorage(input: BuildCreate, config: VmConfig): Map<string, number> {
  const sizes = new Map<string, number>()
  for (const [key, value] of Object.entries(config)) {
    if (!DATA_DISK_KEY_RE.test(key) && !/^(efidisk|tpmstate)\d+$/.test(key)) continue
    const parsed = parseDriveString(String(value))
    if (!parsed.ok || parsed.drive.isCdrom || !parsed.drive.storage) continue
    const size = parseSize(parsed.drive.opts.find(([k]) => k === "size")?.[1])
    if (size === undefined) console.warn(`[vdi] template build from VM ${input.sourceVmid}: ${key} has no size, it is not counted in the space it needs`)
    const storage = input.storage ?? parsed.drive.storage
    sizes.set(storage, (sizes.get(storage) ?? 0) + (size ?? 0))
  }
  return sizes
}

/**
 * Is there room for the whole disks, with the margin of the migrations? A thin
 * copy takes less at first, but it is the free space that is there: a pool that
 * fills up stops every VM on it. What is not known refuses nothing.
 */
function hasRoom(input: BuildCreate, config: VmConfig, storages: Map<string, StorageRow>): boolean {
  return [...sizesByStorage(input, config)].every(([name, required]) => {
    const row = storages.get(name)
    if (typeof row?.avail !== "number" || !row.total) {
      console.warn(`[vdi] template build from VM ${input.sourceVmid}: the free space of ${name} on ${input.sourceNode} is not known, it is not checked`)
      return true
    }
    const space = evaluateTargetSpace(name, row, required)
    if (!space.sufficient) console.warn(`[vdi] template build from VM ${input.sourceVmid} refused: ${gib(space.availableBytes)} GiB free on ${name}, ${gib(required)} GiB needed and a 10 % margin`)
    return space.sufficient
  })
}

/** The storage the copy goes to, or those of the disks of the source. */
async function checkStorage(conn: Conn, user: VdiUser, input: BuildCreate, vdcId: string | null, config: VmConfig): Promise<Refusal | null> {
  if (input.storage && vdcId) {
    const infra = await getTenantInfrastructureScope(user.tenantId, { ignoreVdcContext: true })
    if (infra.kind !== "iaas" || !infra.vdcScope || !writableStoragesFor(infra.vdcScope, input.connectionId).has(input.storage)) return refuse("storage_not_allowed", 403)
  }
  const storages = await storagesOf(conn, input.sourceNode)
  if (input.storage && !storages.get(input.storage)?.content?.split(",").includes("images")) return refuse("storage_not_allowed", 403)
  if ([...sizesByStorage(input, config).keys()].some(s => NO_TEMPLATE.has(storages.get(s)?.type ?? ""))) return refuse("storage_no_template", 400)
  return hasRoom(input, config, storages) ? null : refuse("not_enough_space", 409)
}

/** Names already in use, among what the tenant may see: another tenant's are not told. */
export async function nameTaken(user: VdiUser, input: Pick<BuildCreate, "connectionId" | "name">, vdcPool: string | null, vms: VmRow[]): Promise<boolean> {
  const name = input.name.toLowerCase()
  if (vms.some(v => (vdcPool === null || v.pool === vdcPool) && v.name.toLowerCase() === name)) return true
  const builds = await prisma.vdiTemplateBuild.findMany({
    where: { connectionId: input.connectionId, step: { notIn: ["done", "error"] }, ...(vdcPool !== null && { tenantId: user.tenantId }) }, select: { name: true },
  })
  return builds.some(b => b.name.toLowerCase() === name)
}

/** Did Proxmox itself refuse? A gateway in front of it, or the node it asked for us, may only have lost the answer. */
export function refusedByProxmox(e: unknown): boolean {
  const status = answeredStatus(e)
  return status !== undefined && status >= 400 && status < 595 && ![502, 503, 504].includes(status)
}

/**
 * Copies the VM and records the build. The row comes first, with the VMID the
 * copy will have, so that a copy whose answer is lost, or that outlives this
 * process, is still found by the reconciler.
 */
export async function startBuild(user: VdiUser, input: BuildInput, now: () => Date = () => new Date()): Promise<Refusal | { ok: true; build: VdiTemplateBuild }> {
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
      const desktop = await checkDesktop(user, input)
      if (desktop) return desktop
      if (source.type !== "qemu") return refuse("source_not_qemu", 400)
      const beingBuilt = await prisma.vdiTemplateBuild.count({ where: { connectionId: input.connectionId, vmid: input.sourceVmid, step: { not: "done" } } })
      if (beingBuilt > 0) return refuse("source_is_template", 400)
      // The copy is made on the node of its source, and stays there.
      if (!(await seesTasks(conn, source.node))) return refuse("connection_no_audit", 400)
      config = await vmConfig(conn, source.node, source.vmid)
      const refusal = checkSource(source, config) ?? checkVersion(input, config)
      if (refusal) return refusal
      if ((await vmStatus(conn, source.node, source.vmid)) !== "stopped") return refuse("source_running", 409)
      const storage = await checkStorage(conn, user, input, vdcId, config)
      if (storage) return storage
      const quota = await checkSize(input, vdcId, vdcPool, config)
      if (quota) return quota
    } catch (e) {
      logVdiFailure(`template build from VM ${input.sourceVmid}, checks`, e)
      return refuse("inventory_unavailable", 503)
    }
    if (await nameTaken(user, input, vdcPool, vms)) return refuse("name_taken", 409)
    return copySource(conn, user, owner, input, scope, config, vms, now)
  }).catch(e => {
    // A vDC that was turned off gives no access to its connection any more.
    if (isConnectionNotFoundError(e)) return refuse("not_found", 404)
    throw e
  })
}

/**
 * What may have changed since the checks, which take a while: looked at again right
 * before the clone. First that it is still the same VM: destroyed since, its VMID
 * may be that of another tenant's VM, whose disks would be copied, and of which
 * nothing may be said. The digest is that of the whole config file, pending
 * changes included, so that both ways to read it give the same one. Any change
 * made meanwhile refuses the build too.
 */
async function checkAgain(conn: Conn, user: VdiUser, input: BuildCreate, vdcPool: string | null, source: VmConfig): Promise<Refusal | null> {
  // Others fill the storage meanwhile.
  const storages = await storagesOf(conn, input.sourceNode).catch(() => new Map<string, StorageRow>())
  if (!hasRoom(input, source, storages)) return refuse("not_enough_space", 409)
  const status = await vmStatus(conn, input.sourceNode, input.sourceVmid)
  const inVdc = vdcPool === null || (await clusterVms(conn)).some(v => v.vmid === input.sourceVmid && v.pool === vdcPool)
  const config = await vmConfig(conn, input.sourceNode, input.sourceVmid, true)
  if (!inVdc || !source.digest || config.digest !== source.digest) return refuse("not_found", 404)
  // Started since: Proxmox would copy its disks while it writes to them.
  if (status !== "stopped") return refuse("source_running", 409)
  // What was removed while the VM ran is there until its next start: hidden from the config read before, but copied.
  if (reachesHost(config)) return refuse("source_host_access", 400)
  // Handed out since. After this, nothing holds it back: its user has no file in it before it has started, and their account is made.
  return checkDesktop(user, input)
}

async function copySource(conn: Conn, user: VdiUser, owner: VmOwner, input: BuildInput, { vdcId, vdcPool }: { vdcId: string | null; vdcPool: string | null }, source: VmConfig, vms: VmRow[], now: () => Date): Promise<Refusal | { ok: true; build: VdiTemplateBuild }> {
  const taken = new Set([
    ...vms.map(v => v.vmid),
    ...(await prisma.vdiDesktop.findMany({ select: { vmid: true } })).map(d => d.vmid),
    ...(await prisma.vdiTemplateBuild.findMany({ where: { step: { not: "done" } }, select: { vmid: true } })).flatMap(b => b.vmid ?? []),
  ])
  const nextVmid = vmidAllocator()
  const id = randomUUID()
  const forget = async (refusal: Refusal) => {
    await dropBuild({ id })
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
    const place = { tenantId: user.tenantId, vdcId, connectionId: input.connectionId, createdAt: at }
    // The note of a first version is that of its template.
    const template = { id: input.of?.templateId ?? id, ...place, name: input.name, note: input.of ? null : input.note || null }
    const data = { ...place, templateId: template.id, version: input.of?.version ?? 1, cores: input.cores ?? null, memoryMb: input.memoryMb ?? null, sourceVmid: input.sourceVmid, sourceNode: input.sourceNode, vmid, node: input.sourceNode, name: input.name, note: input.of ? input.note || null : null, system: systemOf(source) === "linux" ? "linux" : null, step: "copy", stepAt: at, createdBy: user.id }
    if (attempt > 1) await prisma.vdiTemplateBuild.update({ where: { id }, data: { vmid } })
    else {
      try {
        await prisma.$transaction(async tx => {
          if (!input.of) await tx.vdiTemplate.create({ data: template })
          await tx.vdiTemplateBuild.create({ data: { id, ...data } })
        })
      } catch (e) {
        // Another request took this version first, or the template has just gone with its last one.
        if (!input.of || !(e instanceof Prisma.PrismaClientKnownRequestError)) throw e
        if (e.code === "P2002") return refuse("version_in_progress", 409)
        if (e.code === "P2003") return refuse("not_found", 404)
        throw e
      }
    }

    // Apart from the clone: a check that fails asked for no copy, and leaves nothing to look for.
    const refusal = await checkAgain(conn, user, input, vdcPool, source).catch(e => {
      logVdiFailure(`template build ${id}, last checks of VM ${input.sourceVmid}`, e)
      return refuse("inventory_unavailable", 503)
    })
    if (refusal) return forget(refusal)

    let upid = ""
    try {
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
    return { ok: true, build: await recorded(template, { id, ...data }, upid) }
  }
}

/** Whatever its step is by now. A row deleted and forgotten meanwhile comes back, so that its VM is destroyed. */
async function recorded(template: Prisma.VdiTemplateUncheckedCreateInput, data: Prisma.VdiTemplateBuildUncheckedCreateInput, upid: string): Promise<VdiTemplateBuild> {
  await prisma.vdiTemplate.upsert({ where: { id: template.id }, update: {}, create: template })
  return prisma.vdiTemplateBuild.upsert({ where: { id: data.id }, update: upid ? { upid } : {}, create: { ...data, step: "deleting", upid: upid || null } })
}

/** The tenant hears its own quota figures; any other refusal is a code, its text in the log. */
async function cloneRefusal(response: Response): Promise<Refusal> {
  const body = await response.json().catch(() => ({}))
  if (body?.error === "Quota exceeded") return { ...refuse("quota_exceeded", 409), violations: Array.isArray(body.violations) ? body.violations.map(String) : [] }
  logVdiFailure("template build, clone refused", new Error(String(body?.error ?? response.status)))
  return refuse("clone_refused", response.status)
}
