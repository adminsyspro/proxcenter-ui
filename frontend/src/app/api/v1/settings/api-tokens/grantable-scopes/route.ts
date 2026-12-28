import { NextResponse } from "next/server"

import { getCurrentTenantId, userHasAccessToTenant } from "@/lib/tenant"
import { holdsScope, holdsWriteScope } from "@/lib/api-tokens/grantable"
import { EDITABLE_TOKEN_SELECT, editableScopes, scopesOf } from "@/lib/api-tokens/editScopes"
import { isVdcTenant } from "@/lib/api-tokens/mint"
import { prisma } from "@/lib/db/prisma"
import { getServiceAccount } from "@/lib/service-accounts"
import { DEFAULT_TENANT_ID } from "@/lib/tenant/constants"
import { ALL_SCOPE_IDS, FLEET_SCOPE_IDS, isCreatorCheckedScope, NOT_FOR_VDC_TENANT_SCOPE_IDS, PROVIDER_ONLY_SCOPE_IDS, withScopeParts } from "@/lib/api-tokens/scopes"

import { requireApiTokenAdmin, targetTenantRefusal, tenantMemberRefusal, tenantVisibleToCaller } from "../_shared"

export const runtime = "nodejs"

// Which scopes the caller could put on a token for this tenant and connection
// perimeter (mirrors the creation-time check). Not license-gated, like the
// token list. With `serviceAccountId` (issue #1404) the tenant is the
// account's, and only the scopes the account itself holds are kept. With
// `tokenId` the answer is about that token: what an edit may leave on it,
// and what it carries now.
export async function GET(req: Request) {
  const guard = await requireApiTokenAdmin()
  if (!guard.ok) return guard.response!
  const ctx = guard.ctx!

  const params = new URL(req.url).searchParams
  const tokenId = params.get("tokenId")
  if (tokenId) {
    const token = await prisma.apiToken.findUnique({ where: { id: tokenId }, select: EDITABLE_TOKEN_SELECT })
    if (!token || !(await tenantVisibleToCaller(ctx, token.tenantId))) {
      return NextResponse.json({ error: "API token not found" }, { status: 404 })
    }
    // Rights can be taken away from any token the caller sees, added in a tenant they belong to.
    const outsider = await tenantMemberRefusal(ctx, token.tenantId)
    const grantable = outsider ? withScopeParts(scopesOf(token)) : await editableScopes(token, ctx)
    return NextResponse.json({ data: { grantable, current: scopesOf(token) } })
  }
  const serviceAccountId = params.get("serviceAccountId")
  let tenantId = params.get("tenantId") || (await getCurrentTenantId())
  if (serviceAccountId) {
    const callerTenant = await getCurrentTenantId()
    const account = await getServiceAccount(serviceAccountId)
    if (!account || (callerTenant !== DEFAULT_TENANT_ID && account.tenantId !== callerTenant)) {
      return NextResponse.json({ error: "Service account not found" }, { status: 404 })
    }
    tenantId = account.tenantId
  }
  const closed = await targetTenantRefusal(tenantId)
  if (closed) return closed
  const connectionIds = (params.get("connectionIds") ?? "")
    .split(",")
    .map(c => c.trim())
    .filter(Boolean)

  // A token restricted to connections never carries a fleet-wide scope.
  const perimeter = connectionIds.length > 0 ? connectionIds : null
  let candidates = connectionIds.length > 0 ? ALL_SCOPE_IDS.filter(s => !FLEET_SCOPE_IDS.includes(s)) : ALL_SCOPE_IDS
  // A customer tenant's token never carries a scope whose routes answer the provider only.
  if (tenantId !== DEFAULT_TENANT_ID) candidates = candidates.filter(s => !PROVIDER_ONLY_SCOPE_IDS.includes(s))
  if (await isVdcTenant(tenantId)) candidates = candidates.filter(s => !NOT_FOR_VDC_TENANT_SCOPE_IDS.includes(s))
  if (serviceAccountId) {
    const held: string[] = []
    for (const scope of candidates) if (await holdsScope(serviceAccountId, tenantId, scope, perimeter)) held.push(scope)
    candidates = held
  }
  if (ctx.isAdmin) return NextResponse.json({ data: { grantable: [...candidates] } })

  if (!ctx.userId || !(await userHasAccessToTenant(ctx.userId, tenantId))) {
    return NextResponse.json({ error: "Tenant not accessible" }, { status: 403 })
  }

  const grantable: string[] = []
  for (const scope of candidates) {
    if (!isCreatorCheckedScope(scope) || await holdsWriteScope(ctx.userId, tenantId, scope, perimeter)) grantable.push(scope)
  }
  return NextResponse.json({ data: { grantable } })
}
