// VDI portals paired with this ProxCenter (roadmap#285): list and pair. Provider
// tenant only; ProxCenter keeps the Ed25519 public key and the allowed source CIDRs.
import { randomUUID } from "node:crypto"

import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { prisma } from "@/lib/db/prisma"
import { requireVdiManage, vdiCode, type VdiUser } from "@/lib/vdi/guard"
import { keyFingerprint, normalizePortalKey, portalCreateSchema, portalView, providerOnly } from "@/lib/vdi/portalApi"

export const runtime = "nodejs"

export async function GET() {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const notProvider = providerOnly(access.user as VdiUser)
  if (notProvider) return notProvider

  const rows = await prisma.vdiPortal.findMany({ orderBy: { name: "asc" } })
  return NextResponse.json({ data: rows.map(portalView) })
}

async function handlePost(req: Request) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const notProvider = providerOnly(access.user as VdiUser)
  if (notProvider) return notProvider

  const parsed = portalCreateSchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: "invalid_input", details: parsed.error.flatten() }, { status: 400 })
  const input = parsed.data
  const publicKey = normalizePortalKey(input.publicKey)
  if (!publicKey) return vdiCode("bad_public_key", 400)

  if (await prisma.vdiPortal.findUnique({ where: { name: input.name }, select: { id: true } })) return vdiCode("name_taken", 409)

  let portal
  try {
    portal = await prisma.vdiPortal.create({
      data: { id: randomUUID(), name: input.name, publicKey, allowedCidrs: input.allowedCidrs, enabled: input.enabled },
    })
  } catch (e: any) {
    if (e?.code === "P2002") return vdiCode("name_taken", 409)
    throw e
  }

  await audit({
    action: "vdi.portal.create", category: "vdi", resourceType: "vdi_portal", resourceId: portal.id, resourceName: portal.name,
    details: { keyFingerprint: keyFingerprint(portal.publicKey), allowedCidrs: portal.allowedCidrs, enabled: portal.enabled },
  })
  return NextResponse.json({ data: portalView(portal) }, { status: 201 })
}

export const POST = withAudit({ category: "vdi", resourceType: "vdi_portal", action: "vdi.portal.create", resourceNameBodyField: "name" }, handlePost)
