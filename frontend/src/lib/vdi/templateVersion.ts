/** A new version of a template (roadmap#285): its source VM, updated since, is prepared once more beside the versions there are. */
import type { VdiTemplateBuild } from "@prisma/client"
import { z } from "zod"

import { prisma } from "@/lib/db/prisma"
import { PERMISSIONS } from "@/lib/rbac"

import { holdsOnVm, type VdiUser } from "./guard"
import { buildCreateSchema, refuse, startBuild, type Refusal } from "./templateBuildStart"
import { templatePatchSchema } from "./templateEdit"
import { versionName } from "./templateSettings"

export const versionCreateSchema = z.object({
  sourceVmid: buildCreateSchema.shape.sourceVmid,
  sourceNode: buildCreateSchema.shape.sourceNode,
  storage: buildCreateSchema.shape.storage,
  note: buildCreateSchema.shape.note,
  cores: templatePatchSchema.shape.cores,
  memoryMb: templatePatchSchema.shape.memoryMb,
}).strict()

export async function startVersion(user: VdiUser, templateId: string, input: z.infer<typeof versionCreateSchema>, now?: () => Date): Promise<Refusal | { ok: true; build: VdiTemplateBuild }> {
  const template = await prisma.vdiTemplate.findFirst({ where: { id: templateId, tenantId: user.tenantId }, include: { builds: { orderBy: { version: "desc" } } } })
  if (!template) return refuse("not_found", 404)
  const { connectionId, vdcId, name, builds } = template
  // The right of the clone route, on that very VM; refused like a VM that does not exist.
  if (!(await holdsOnVm(user, { connectionId, node: input.sourceNode, vmid: input.sourceVmid }, PERMISSIONS.VM_CLONE))) return refuse("not_found", 404)
  // One that failed too: it is deleted first, and its number is taken again.
  if (builds.some(b => b.step !== "done")) return refuse("version_in_progress", 409)
  const version = (builds[0]?.version ?? 0) + 1
  return startBuild(user, { ...input, connectionId, vdcId, name: versionName(name, version), of: { templateId, version, system: builds.find(b => b.system)?.system ?? null } }, now)
}
