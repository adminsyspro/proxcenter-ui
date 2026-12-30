import type { VdiTemplateBuild } from "@prisma/client"

import { audit } from "@/lib/audit"

/** The row says nothing of a Windows yet: which one it is, its copy will tell. */
export const auditStart = (build: VdiTemplateBuild) => audit({
  action: "vdi.template.build", category: "vdi", resourceType: "vdi_template_build", resourceId: build.id, resourceName: build.name,
  details: { phase: "started", version: build.version, connectionId: build.connectionId, vdcId: build.vdcId, sourceVmid: build.sourceVmid, vmid: build.vmid, system: build.system ?? "windows" },
})
