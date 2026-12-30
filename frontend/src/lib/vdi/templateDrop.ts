/** What keeps a template in Proxmox, and the end of its row (roadmap#285). */
import type { Prisma } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"

/**
 * Does a pool clone the template under this number, does an update lead to it, or
 * does a desktop come from it? A linked clone reads the disks of its template, and
 * some storages let them be destroyed all the same.
 */
export async function isNumberUsed(connectionId: string, vmid: number): Promise<boolean> {
  const [pools, desktops, updates] = await Promise.all([
    prisma.vdiPool.count({ where: { connectionId, templateVmid: vmid } }),
    prisma.vdiDesktop.count({ where: { templateVmid: vmid, pool: { connectionId } } }),
    prisma.vdiPoolUpdate.count({ where: { state: { in: ["scheduled", "running"] }, build: { connectionId, vmid } } }),
  ])
  return pools + desktops + updates > 0
}

/** A template goes with its last version. Whether the build was there, as `where` says. */
export const dropBuild = (where: Prisma.VdiTemplateBuildWhereUniqueInput) => prisma.$transaction(async tx => {
  const build = await tx.vdiTemplateBuild.findUnique({ where, select: { templateId: true } })
  const { count } = await tx.vdiTemplateBuild.deleteMany({ where })
  if (build && count > 0) await tx.vdiTemplate.deleteMany({ where: { id: build.templateId, builds: { none: {} } } })
  return count > 0
})
