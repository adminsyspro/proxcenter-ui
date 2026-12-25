// One Active Directory domain (roadmap#285): change it, lend it, delete it.
// Provider tenant only. What a pool that uses it stands on is refused with 409
// domain_in_use and the names of the pools.
import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { domainPatchSchema } from "@/lib/vdi/api"
import { deleteDomain, domainView, refuseDomain, refuseInput, updateDomain } from "@/lib/vdi/domains"
import { requireProvider } from "@/lib/vdi/portalApi"

export const runtime = "nodejs"

type Ctx = { params: Promise<{ domainId: string }> }

async function handlePatch(req: Request, ctx: Ctx) {
  const denied = await requireProvider()
  if (denied) return denied
  const id = (await ctx.params).domainId

  const parsed = domainPatchSchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return refuseInput("vdi.domain.update", parsed.error, { id })
  let updated
  try {
    updated = await updateDomain(id, parsed.data)
  } catch (e) {
    return refuseDomain("vdi.domain.update", e, { id })
  }
  const { domain, changes } = updated
  await audit({ action: "vdi.domain.update", category: "vdi", resourceType: "vdi_domain", resourceId: id, resourceName: domain.name, details: { changes } })
  return NextResponse.json({ data: domainView(domain) })
}

async function handleDelete(_req: Request, ctx: Ctx) {
  const denied = await requireProvider()
  if (denied) return denied
  const id = (await ctx.params).domainId

  let domain
  try {
    domain = await deleteDomain(id)
  } catch (e) {
    return refuseDomain("vdi.domain.delete", e, { id })
  }
  await audit({ action: "vdi.domain.delete", category: "vdi", resourceType: "vdi_domain", resourceId: id, resourceName: domain.name })
  return NextResponse.json({ data: { id } })
}

export const PATCH = withAudit({ category: "vdi", resourceType: "vdi_domain", resourceParam: "domainId", action: "vdi.domain.update", omitRequest: true }, handlePatch)
export const DELETE = withAudit({ category: "vdi", resourceType: "vdi_domain", resourceParam: "domainId", action: "vdi.domain.delete" }, handleDelete)
