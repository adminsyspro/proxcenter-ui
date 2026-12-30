/**
 * Changes a template that ProxCenter prepared (roadmap#285): its name, its note,
 * and the processor and memory the next desktops of its last version get. The
 * desktops that exist keep theirs, and so do its older versions, with the name they
 * have in Proxmox.
 *
 * Everything but the note is written to Proxmox, on the very VM of that version: a
 * template destroyed by hand gives its number to any other VM, so its mark is
 * read again first, and the digest of what was read goes with the change.
 * Proxmox comes before the row: when the row then fails, the same request does
 * the rest.
 */
import type { VdiTemplate, VdiTemplateBuild } from "@prisma/client"
import { z } from "zod"

import { audit } from "@/lib/audit"
import { setCachedGuestConfig } from "@/lib/cache/inventoryCache"
import { isConnectionNotFoundError } from "@/lib/connections/getConnection"
import { prisma } from "@/lib/db/prisma"
import { PERMISSIONS } from "@/lib/rbac"

import { checkConnectionScope } from "./api"
import { holdsOnVm, type VdiUser } from "./guard"
import { logVdiFailure } from "./log"
import { hasBuildMark } from "./templateBuildCopy"
import { clusterVms, onConnection, templateBuildPve, vmConfig } from "./templateBuildPve"
import { buildCreateSchema, checkQuota, nameTaken, refuse, refusedByProxmox, type Refusal } from "./templateBuildStart"
import { configChange, hasNumaLayout, settingsAfter, settingsOf, versionName, type Settings } from "./templateSettings"

export const templatePatchSchema = z.object({
  name: buildCreateSchema.shape.name,
  note: buildCreateSchema.shape.note,
  cores: z.number().int().min(1).max(128),
  memoryMb: z.number().int().min(512).max(1_048_576),
}).partial().strict().refine(p => Object.values(p).some(v => v !== undefined))

type TemplatePatch = z.infer<typeof templatePatchSchema>
const isConflict = (e: unknown) => /detected modified configuration/i.test(e instanceof Error ? e.message : String(e))

/** On Proxmox. `written`: something had to be. */
async function changeTemplate(user: VdiUser, build: VdiTemplateBuild & { vmid: number }, vdcPool: string | null, patch: Partial<Settings>): Promise<Refusal | { ok: true; written: boolean; before: Settings; after: Settings }> {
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
  if (more.addVcpus > 0 || more.addRamMb > 0) {
    const quota = await checkQuota(build, vdcPool, { type: "config", ...more, addVms: 0 })
    if (quota) return quota
  }
  await templateBuildPve.changeCopy(owner, vm, { ...change, ...(config.digest ? { digest: String(config.digest) } : {}) })
  show()
  return { ok: true, written: true, before, after }
}

export async function editTemplate(user: VdiUser, templateId: string, patch: TemplatePatch): Promise<Refusal | { ok: true; template: VdiTemplate }> {
  const mine = { id: templateId, tenantId: user.tenantId }
  const template = await prisma.vdiTemplate.findFirst({ where: mine, include: { builds: { where: { step: "done", vmid: { not: null } }, orderBy: { version: "desc" }, take: 1 } } })
  if (!template) return refuse("not_found", 404)
  const { builds: [last], ...row } = template
  const { name, note, cores, memoryMb } = patch
  const sized = cores !== undefined || memoryMb !== undefined
  if (sized && !last) return refuse("template_not_ready", 409)
  const scope = await checkConnectionScope(user, row)
  if (scope.ok === false) return scope

  let written = false
  let before: Record<string, unknown> = { name: row.name }
  let after: Record<string, unknown> = { name: name ?? row.name }
  if (last && (name !== undefined || sized)) {
    let changed: Awaited<ReturnType<typeof changeTemplate>>
    try {
      changed = await changeTemplate(user, { ...last, vmid: last.vmid! }, scope.vdcPool, { cores, memoryMb, ...(name !== undefined && { name: versionName(name, last.version) }) })
    } catch (e) {
      // A vDC that was turned off gives no access to its connection any more.
      if (isConnectionNotFoundError(e)) return refuse("not_found", 404)
      logVdiFailure(`template ${row.id}, change of VM ${last.vmid}`, e)
      if (isConflict(e)) return refuse("template_edit_conflict", 409)
      return refusedByProxmox(e) ? refuse("template_edit_refused", 502) : refuse("inventory_unavailable", 503)
    }
    if (changed.ok === false) return changed
    ;({ written, before, after } = changed)
  }
  const next = { name: name ?? row.name, note: note === undefined ? row.note : note || null }
  let saved = false
  try {
    saved = await prisma.$transaction(async tx => {
      const { count } = await tx.vdiTemplate.updateMany({ where: mine, data: { ...(name !== undefined && { name: next.name }), ...(note !== undefined && { note: next.note }) } })
      // The name its VM has by now.
      if (last && name !== undefined) await tx.vdiTemplateBuild.updateMany({ where: { id: last.id, step: "done" }, data: { name: versionName(name, last.version) } })
      return count === 1
    })
  } finally {
    // What Proxmox took is journaled even when the row then fails: asked again, there is nothing left to write.
    if (saved || written) {
      const noted = saved && note !== undefined
      const details = { vmid: last?.vmid ?? null, version: last?.version ?? null, before: { ...before, ...(noted && { note: row.note }) }, after: { ...after, ...(noted && { note: next.note }) } }
      // The journal is in the same database: without it, the log of ProxCenter is what is left.
      await audit({ action: "vdi.template.edit", category: "vdi", resourceType: "vdi_template", resourceId: row.id, resourceName: next.name, details })
        .catch(e => logVdiFailure(`template ${row.id}, journal of its change ${JSON.stringify(details)}`, e))
    }
  }
  // Deleted meanwhile.
  return saved ? { ok: true, template: { ...row, ...next } } : refuse("not_found", 404)
}
