/**
 * Deletes versions of a template (roadmap#285): they are handed to the reconciler,
 * which stops the preparation under way, destroys the VM once Proxmox says that it
 * is the one of that very build, then removes the row, and the template with its last
 * one. Not while anything uses them.
 */
import type { VdiTemplateBuild } from "@prisma/client"

import { audit } from "@/lib/audit"
import { prisma } from "@/lib/db/prisma"
import { PERMISSIONS } from "@/lib/rbac"
import { DEFAULT_TENANT_ID } from "@/lib/tenant/constants"

import { holdsOnVm, type VdiUser } from "./guard"
import { isUsedTemplate } from "./templateBuild"
import { belongsTo } from "./templateBuildCopy"
import { templateBuildPve } from "./templateBuildPve"
import { refuse, type Refusal } from "./templateBuildStart"
import { isNumberUsed } from "./templateDrop"

async function isUsed(build: VdiTemplateBuild): Promise<boolean> {
  const { connectionId, vmid, createdAt, step } = build
  if (vmid === null || !(await isNumberUsed(connectionId, vmid))) return false
  // Its number, and what uses it, may be those of a newer one: Proxmox gives again that of a VM destroyed by hand.
  if (step === "done") return (await prisma.vdiTemplateBuild.count({ where: { connectionId, vmid, createdAt: { gt: createdAt } } })) === 0
  // A conversion that ended after its build had failed. Without an answer of Proxmox, the reconciler finds out before it destroys anything.
  const copy = step === "error" ? await templateBuildPve.copyOnPve({ connectionId, tenantId: DEFAULT_TENANT_ID }, vmid).catch(() => null) : null
  return copy !== null && isUsedTemplate(build, copy.config)
}

/** The right of the deletion of a VM, on that very one, where it is now. None to ask for a copy that never served, which goes with its preparation, nor for a VM that is gone or somebody else's by now: it is left alone. */
async function mayDelete(user: VdiUser, build: VdiTemplateBuild): Promise<boolean> {
  const { connectionId, vmid, step } = build
  if (step !== "done" || vmid === null) return true
  let node = build.node
  try {
    const found = await templateBuildPve.copyOnPve({ connectionId, tenantId: DEFAULT_TENANT_ID }, vmid)
    if (!found || !belongsTo(found.config, build)) return true
    node = found.node
  } catch {
    // Without an answer, the place where it was made.
  }
  return holdsOnVm(user, { connectionId, node, vmid }, PERMISSIONS.VM_DELETE)
}

/** All of them or none: `what` is a version, or a template. */
export async function deleteVersions(user: VdiUser, what: { id: string } | { templateId: string }): Promise<Refusal | { ok: true }> {
  const where = { ...what, tenantId: user.tenantId }
  // Again when the reconciler moved one to another step between the read and the write.
  for (;;) {
    const builds = await prisma.vdiTemplateBuild.findMany({ where, orderBy: { version: "asc" } })
    if (builds.length === 0) return refuse("not_found", 404)
    const left = builds.filter(b => b.step !== "deleting")
    if ((await Promise.all(left.map(b => mayDelete(user, b)))).includes(false)) return refuse("template_delete_forbidden", 403)
    if ((await Promise.all(left.map(isUsed))).includes(true)) return refuse("template_in_use", 409)
    const done = await prisma.$transaction(async tx => {
      for (const { id, step } of left) {
        const { count } = await tx.vdiTemplateBuild.updateMany({ where: { id, step }, data: { step: "deleting", error: null, errorDetail: null } })
        if (count !== 1) throw new Moved()
      }
      return true
    }).catch(e => {
      if (e instanceof Moved) return false
      throw e
    })
    if (!done) continue
    for (const b of left) {
      await audit({
        action: "vdi.template.build_delete", category: "vdi", resourceType: "vdi_template_build", resourceId: b.id, resourceName: b.name,
        details: { step: b.step, vmid: b.vmid, version: b.version },
      })
    }
    return { ok: true }
  }
}

class Moved extends Error {}
