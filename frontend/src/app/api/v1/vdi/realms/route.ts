// Realms (roadmap#285): one per identity source a portal authenticates against
// (LDAP or OIDC), in a tenant. An admin sees and creates those of the current
// tenant; the provider may choose another with `tenantId`, or list those of every
// tenant with `allTenants=1` (the realms a portal may serve).
import { randomUUID } from "node:crypto"

import { NextResponse } from "next/server"

import { audit } from "@/lib/audit"
import { withAudit } from "@/lib/audit/withAudit"
import { prisma } from "@/lib/db/prisma"
import { requireVdiManage, vdiCode, type VdiUser } from "@/lib/vdi/guard"
import { isProvider, providerOnly, realmCreateSchema, realmView, withPortals } from "@/lib/vdi/portalApi"

export const runtime = "nodejs"

/** The tenant asked for: only the provider may name another than its own. */
function chosenTenant(user: VdiUser, asked: string | null | undefined): string | null {
  if (!asked || asked === user.tenantId) return user.tenantId
  return isProvider(user) ? asked : null
}

async function allTenants(user: VdiUser) {
  const notProvider = providerOnly(user)
  if (notProvider) return notProvider
  const [rows, tenants] = await Promise.all([
    prisma.vdiRealm.findMany({ orderBy: [{ name: "asc" }, { id: "asc" }], include: withPortals }),
    prisma.tenant.findMany({ select: { id: true, name: true } }),
  ])
  const names = new Map(tenants.map(t => [t.id, t.name]))
  return NextResponse.json({ data: rows.map(r => ({ ...realmView(user, r), tenantName: names.get(r.tenantId) ?? r.tenantId })) })
}

export async function GET(req: Request) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const user = access.user as VdiUser
  const search = new URL(req.url).searchParams
  if (search.get("allTenants") === "1") return allTenants(user)
  const tenantId = chosenTenant(user, search.get("tenantId"))
  if (!tenantId) return vdiCode("not_found", 404)

  const rows = await prisma.vdiRealm.findMany({ where: { tenantId }, orderBy: { name: "asc" }, include: withPortals })
  return NextResponse.json({ data: rows.map(r => realmView(user, r)) })
}

async function handlePost(req: Request) {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  const user = access.user as VdiUser

  const parsed = realmCreateSchema.safeParse(await req.json().catch(() => null))
  if (!parsed.success) return NextResponse.json({ error: "invalid_input", details: parsed.error.flatten() }, { status: 400 })
  const input = parsed.data
  const tenantId = chosenTenant(user, input.tenantId)
  if (!tenantId) return vdiCode("not_found", 404)
  if (tenantId !== user.tenantId && !(await prisma.tenant.findUnique({ where: { id: tenantId }, select: { id: true } }))) return vdiCode("not_found", 404)

  if (await prisma.vdiRealm.findUnique({ where: { tenantId_name: { tenantId, name: input.name } }, select: { id: true } })) return vdiCode("name_taken", 409)

  let realm
  try {
    realm = await prisma.vdiRealm.create({ data: { id: randomUUID(), tenantId, kind: input.kind, name: input.name, enabled: input.enabled, emailsVerified: input.emailsVerified }, include: withPortals })
  } catch (e: unknown) {
    if ((e as { code?: string } | null)?.code === "P2002") return vdiCode("name_taken", 409)
    throw e
  }
  await audit({
    action: "vdi.realm.create", category: "vdi", resourceType: "vdi_realm", resourceId: realm.id, resourceName: realm.name,
    details: { tenantId, kind: realm.kind, enabled: realm.enabled, emailsVerified: realm.emailsVerified },
  })
  return NextResponse.json({ data: realmView(user, realm) }, { status: 201 })
}

export const POST = withAudit({ category: "vdi", resourceType: "vdi_realm", action: "vdi.realm.create", resourceNameBodyField: "name" }, handlePost)
