/** What the VDI calls a template that ProxCenter prepared: each of its versions is a VM of its own, with another name in Proxmox (roadmap#285). */

import { prisma } from "@/lib/db/prisma"

export interface PreparedName {
  name: string
  version: number
  /** Being destroyed: nothing is to be made from it any more. */
  going: boolean
}

export const vmKey = (connectionId: string, vmid: number) => `${connectionId}:${vmid}`

/** By cluster and number of VM. The newest of a number: Proxmox gives again that of a template destroyed by hand. */
export async function preparedNames(tenantId: string): Promise<Map<string, PreparedName>> {
  const builds = await prisma.vdiTemplateBuild.findMany({
    where: { tenantId, vmid: { not: null } },
    select: { connectionId: true, vmid: true, version: true, step: true, finishedAt: true, template: { select: { name: true } } },
    orderBy: { createdAt: "asc" },
  })
  const names = new Map<string, PreparedName>()
  for (const b of builds) {
    const key = vmKey(b.connectionId, b.vmid!)
    if (b.finishedAt) names.set(key, { name: b.template.name, version: b.version, going: b.step === "deleting" })
    else names.delete(key)
  }
  return names
}
