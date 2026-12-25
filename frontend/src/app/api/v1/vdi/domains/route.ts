// Active Directory domains the desktops of a pool can join (roadmap#285). The
// provider describes them and lends them to tenants; a tenant reads the id and
// the name of those lent to it, nothing else.
import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { prisma } from "@/lib/db/prisma"
import { domainCreateSchema } from "@/lib/vdi/api"
import { createDomain, domainView, refuseDomain, refuseInput, withTenants } from "@/lib/vdi/domains"
import { requireVdiManage, type VdiUser } from "@/lib/vdi/guard"
import { isProvider, requireProvider } from "@/lib/vdi/portalApi"

export const runtime = "nodejs"

export async function GET() {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const user = access.user as VdiUser

  if (!isProvider(user)) {
    const lent = await prisma.vdiDomain.findMany({ where: { tenants: { some: { tenantId: user.tenantId } } }, select: { id: true, name: true }, orderBy: { name: "asc" } })
    return NextResponse.json({ data: lent })
  }
  const domains = await prisma.vdiDomain.findMany({ include: withTenants, orderBy: { name: "asc" } })
  return NextResponse.json({ data: domains.map(domainView) })
}

async function handlePost(req: Request) {
  const denied = await requireProvider()
  if (denied) return denied

  const parsed = domainCreateSchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return refuseInput("vdi.domain.create", parsed.error)
  let domain
  try {
    domain = await createDomain(parsed.data)
  } catch (e) {
    return refuseDomain("vdi.domain.create", e, { name: parsed.data.name })
  }
  const { dnsName, controllers, computersOu } = domain
  await audit({
    action: "vdi.domain.create", category: "vdi", resourceType: "vdi_domain", resourceId: domain.id, resourceName: domain.name,
    details: { dnsName, controllers, computersOu, tenantIds: parsed.data.tenantIds },
  })
  return NextResponse.json({ data: domainView(domain) }, { status: 201 })
}

export const POST = withAudit({ category: "vdi", resourceType: "vdi_domain", action: "vdi.domain.create", resourceNameBodyField: "name", omitRequest: true }, handlePost)
