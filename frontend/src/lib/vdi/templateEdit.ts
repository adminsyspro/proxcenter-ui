/**
 * Changes a template that ProxCenter prepared (roadmap#285): its name, its note,
 * and the processor and memory its next desktops get. The desktops that exist
 * keep theirs.
 *
 * Everything but the note is written to Proxmox, on the very VM of the build: a
 * template destroyed by hand gives its number to any other VM, so its mark is
 * read again first, and the digest of what was read goes with the change.
 * Proxmox comes before the row: when the row then fails, the same request does
 * the rest.
 */
import type { VdiTemplateBuild } from "@prisma/client"
import { z } from "zod"

import { audit } from "@/lib/audit"
import { setCachedGuestConfig } from "@/lib/cache/inventoryCache"
import { isConnectionNotFoundError } from "@/lib/connections/getConnection"
import { prisma } from "@/lib/db/prisma"
import { mergeMemoryProperty, parseMemoryProperty } from "@/lib/proxmox/memoryProperty"
import { PERMISSIONS } from "@/lib/rbac"
import { checkVdcQuota } from "@/lib/vdc/quota"

import { checkConnectionScope } from "./api"
import { holdsOnVm, type VdiUser } from "./guard"
import { logVdiFailure } from "./log"
import { hasBuildMark, type VmConfig } from "./templateBuildCopy"
import { clusterVms, onConnection, templateBuildPve, vmConfig } from "./templateBuildPve"
import { buildCreateSchema, nameTaken, refuse, refusedByProxmox, type Refusal } from "./templateBuildStart"

export const buildPatchSchema = z.object({
  name: buildCreateSchema.shape.name,
  note: buildCreateSchema.shape.note,
  cores: z.number().int().min(1).max(128),
  memoryMb: z.number().int().min(512).max(1_048_576),
}).partial().strict().refine(p => Object.values(p).some(v => v !== undefined))

export type BuildPatch = z.infer<typeof buildPatchSchema>
type Settings = { name: string; cores: number; memoryMb: number }

/** As Proxmox counts them: one core, and 512 MB, for a VM that says nothing; `vcpus` where a VM starts with fewer than it has. */
const settingsOf = (config: VmConfig): Settings => ({
  name: String(config.name ?? ""),
  cores: Number(config.vcpus) || (Number(config.cores) || 1) * (Number(config.sockets) || 1),
  memoryMb: parseMemoryProperty(config.memory).current ?? 512,
})

/** What to write, nothing when the template is already so. */
export function configChange(config: VmConfig, patch: BuildPatch): Record<string, string> {
  const now = settingsOf(config)
  const change: Record<string, string> = {}
  if (patch.name !== undefined && patch.name !== now.name) change.name = patch.name
  if (patch.cores !== undefined && patch.cores !== now.cores) {
    Object.assign(change, { cores: `${patch.cores}`, sockets: "1" })
    // The desktops start with what was asked for, not with a part of it.
    if (config.vcpus !== undefined) change.delete = "vcpus"
  }
  if (patch.memoryMb !== undefined && patch.memoryMb !== now.memoryMb) {
    change.memory = mergeMemoryProperty(config.memory, patch.memoryMb) ?? `${patch.memoryMb}`
    // Proxmox refuses a minimum above the maximum.
    if (Number(config.balloon) > patch.memoryMb) change.balloon = `${patch.memoryMb}`
  }
  return change
}

/** What the template is once `change` is written. */
const settingsAfter = (config: VmConfig, change: Record<string, string>): Settings => {
  const { delete: dropped, ...set } = change
  return settingsOf({ ...config, ...set, ...(dropped && { [dropped]: undefined }) })
}

/** Processors and memory shared out by hand between NUMA nodes: Proxmox starts no VM whose shares do not add up to its memory. */
const hasNumaLayout = (config: VmConfig) => Object.keys(config).some(k => /^numa\d+$/.test(k))

const isConflict = (e: unknown) => /detected modified configuration/i.test(e instanceof Error ? e.message : String(e))

/** On Proxmox. `written`: something had to be. */
async function changeTemplate(user: VdiUser, build: VdiTemplateBuild & { vmid: number }, vdcPool: string | null, patch: BuildPatch): Promise<Refusal | { ok: true; written: boolean; before: Settings; after: Settings }> {
  const owner = { connectionId: build.connectionId, tenantId: user.tenantId }
  const read = await onConnection(owner, async conn => {
    const vms = await clusterVms(conn)
    const vm = vms.find(v => v.vmid === build.vmid)
    if (!vm || vm.type !== "qemu" || !vm.template || (vdcPool !== null && vm.pool !== vdcPool)) return null
    return { vms, vm, config: await vmConfig(conn, vm.node, vm.vmid) }
  })
  if (!read || Number(read.config.template) !== 1 || !hasBuildMark(read.config, build.id)) return refuse("template_changed", 409)
  const { vms, vm, config } = read
  if (!(await holdsOnVm(user, { connectionId: build.connectionId, node: vm.node, vmid: vm.vmid }, PERMISSIONS.VM_CONFIG))) return refuse("template_edit_forbidden", 403)

  const change = configChange(config, patch)
  const before = settingsOf(config)
  const after = settingsAfter(config, change)
  // The lists read the inventory: late, they would show what was there before.
  const show = () => setCachedGuestConfig(build.connectionId, "qemu", vm.vmid, { name: after.name, cores: after.cores, memory: after.memoryMb * 1024 ** 2 })
  if (Object.keys(change).length === 0) {
    show()
    return { ok: true, written: false, before, after }
  }
  if ((change.cores || change.memory) && hasNumaLayout(config)) return refuse("template_numa_layout", 409)
  if (change.name && await nameTaken(user, { connectionId: build.connectionId, name: change.name }, vdcPool, vms.filter(v => v.vmid !== vm.vmid))) return refuse("name_taken", 409)

  const more = { addVcpus: Math.max(0, after.cores - before.cores), addRamMb: Math.max(0, after.memoryMb - before.memoryMb) }
  if (build.vdcId && vdcPool !== null && (more.addVcpus > 0 || more.addRamMb > 0)) {
    const quota = await prisma.vdcQuota.findUnique({
      where: { vdcId: build.vdcId }, select: { maxVcpus: true, maxRamMb: true, maxStorageMb: true, maxVms: true, maxSnapshots: true, maxBackups: true },
    })
    const check = await checkVdcQuota(build.connectionId, vdcPool, quota, { type: "config", ...more, addVms: 0 })
    if (!check.allowed) return { ...refuse("quota_exceeded", 409), violations: check.violations }
  }
  await templateBuildPve.changeCopy(owner, vm, { ...change, ...(config.digest ? { digest: String(config.digest) } : {}) })
  show()
  return { ok: true, written: true, before, after }
}

export async function editTemplate(user: VdiUser, buildId: string, patch: BuildPatch): Promise<Refusal | { ok: true; build: VdiTemplateBuild }> {
  const mine = { id: buildId, tenantId: user.tenantId }
  const build = await prisma.vdiTemplateBuild.findFirst({ where: mine })
  if (!build) return refuse("not_found", 404)
  const { vmid } = build
  if (build.step !== "done" || vmid === null) return refuse("template_not_ready", 409)
  const scope = await checkConnectionScope(user, build)
  if (scope.ok === false) return scope

  let written = false
  let before: Record<string, unknown> = {}
  let after: Record<string, unknown> = {}
  if (patch.name !== undefined || patch.cores !== undefined || patch.memoryMb !== undefined) {
    let changed: Awaited<ReturnType<typeof changeTemplate>>
    try {
      changed = await changeTemplate(user, { ...build, vmid }, scope.vdcPool, patch)
    } catch (e) {
      // A vDC that was turned off gives no access to its connection any more.
      if (isConnectionNotFoundError(e)) return refuse("not_found", 404)
      logVdiFailure(`template ${build.id}, change of VM ${vmid}`, e)
      if (isConflict(e)) return refuse("template_edit_conflict", 409)
      return refusedByProxmox(e) ? refuse("template_edit_refused", 502) : refuse("inventory_unavailable", 503)
    }
    if (changed.ok === false) return changed
    ;({ written, before, after } = changed)
  }
  const next = { name: patch.name ?? build.name, note: patch.note === undefined ? build.note : patch.note || null }
  let saved = false
  try {
    const { count } = await prisma.vdiTemplateBuild.updateMany({
      where: { ...mine, step: "done" },
      data: { ...(patch.name !== undefined && { name: next.name }), ...(patch.note !== undefined && { note: next.note }) },
    })
    saved = count === 1
  } finally {
    // What Proxmox took is journaled even when the row then fails: asked again, there is nothing left to write.
    if (saved || written) {
      const note = saved && patch.note !== undefined
      const details = { vmid, before: { ...before, ...(note && { note: build.note }) }, after: { ...after, ...(note && { note: next.note }) } }
      // The journal is in the same database: without it, the log of ProxCenter is what is left.
      await audit({ action: "vdi.template.edit", category: "vdi", resourceType: "vdi_template_build", resourceId: build.id, resourceName: next.name, details })
        .catch(e => logVdiFailure(`template ${build.id}, journal of its change ${JSON.stringify(details)}`, e))
    }
  }
  // Taken off the list meanwhile.
  return saved ? { ok: true, build: { ...build, ...next } } : refuse("not_found", 404)
}
