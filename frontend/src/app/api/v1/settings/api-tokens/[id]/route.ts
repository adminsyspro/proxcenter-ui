import { NextResponse } from "next/server"

import { prisma } from "@/lib/db/prisma"
import { addedScopes, EDITABLE_TOKEN_SELECT, scopeJudge, scopesOf, type EditableToken } from "@/lib/api-tokens/editScopes"
import { deleteApiToken, isScopeList, SCOPE_LIST_ERROR, updateTokenScopes } from "@/lib/api-tokens/mint"
import { ALL_SCOPE_IDS } from "@/lib/api-tokens/scopes"
import { requireFeature } from "@/lib/auth/requireEnterprise"
import { Features } from "@/lib/license/features"

import { requireApiTokenAdmin, tenantMemberRefusal, tenantVisibleToCaller, TOKEN_VIEW_SELECT, type ApiTokenRbacContext } from "../_shared"
import { withAudit } from "@/lib/audit/withAudit"

export const runtime = "nodejs"

// Hard delete: the row is REMOVED. This replaced the original soft revocation
// (spec section 5, revoked_at kept for the audit trail) on owner feedback --
// "supprimer" has to mean the token is gone, not greyed out in the table.
//
// The audit trail does not depend on the row surviving: audit_logs.api_token_id
// was created deliberately WITHOUT a foreign key precisely so journal entries
// outlive the token they describe (see the 20260728000000_api_tokens
// migration). What is genuinely lost is the token's own history, last_used_at
// above all -- that is the accepted cost of the row disappearing.
//
// NOT idempotent, unlike the revocation it replaces: a second DELETE on the
// same id answers 404. That is the honest answer once the row is gone, and the
// only caller reloads the list rather than reading this response.
//
// NOT license-gated (D6): an administrator can still delete a token after the
// option lapses.
async function handleDelete(_req: Request, ctx: { params: Promise<{ id: string }> | { id: string } }) {
  const guard = await requireApiTokenAdmin()
  if (!guard.ok) return guard.response!

  const rbac = guard.ctx!

  const params = await Promise.resolve(ctx.params)
  const id = params?.id
  if (!id) return NextResponse.json({ error: "Missing params.id" }, { status: 400 })

  const token = await prisma.apiToken.findUnique({
    where: { id },
    select: { id: true, name: true, tenantId: true, tokenPrefix: true, serviceAccountId: true },
  })
  const visible = token && (await tenantVisibleToCaller(rbac, token.tenantId))
  if (!visible) return NextResponse.json({ error: "API token not found" }, { status: 404 })

  // Atomic with the audit row (fix round 1, finding 1): if the audit insert
  // fails, the delete must roll back too. A credential vanishing with no
  // journal entry to show for it is worse here than it was for revocation --
  // there would be nothing left anywhere to say the token ever existed.
  try {
    await deleteApiToken(token)
  } catch (e: any) {
    return NextResponse.json({ error: e?.message || "Internal server error" }, { status: 500 })
  }

  return NextResponse.json({ data: { id, deleted: true } })
}

const changedMeanwhile = () => NextResponse.json({ error: "This token changed meanwhile: open it again" }, { status: 409 })

/** Why the caller cannot give the token the scopes it does not carry yet, or null. */
async function addRefusal(rbac: ApiTokenRbacContext, token: EditableToken, wanted: string[]): Promise<Response | null> {
  const added = addedScopes(token, wanted)
  if (added.length === 0) return null
  const foreign = await tenantMemberRefusal(rbac, token.tenantId)
  if (foreign) return foreign
  const judge = await scopeJudge(token, rbac)
  for (const scope of added) {
    const refusal = await judge(scope)
    if (refusal) return NextResponse.json(refusal.body, { status: refusal.status })
  }
  return null
}

// Change the rights of a token: { scopes, previous } replaces the whole list,
// `previous` being the one the caller saw, so that a change made meanwhile by
// someone else is never undone unseen. Secret, name, tenant, connections,
// expiry and creator stay. Adding a right follows the rules of editScopes.ts;
// removing one is always allowed. License-gated like creation (D6).
async function handlePatch(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const guard = await requireApiTokenAdmin()
  if (!guard.ok) return guard.response!
  const gate = await requireFeature(Features.API_ACCESS)
  if (gate) return gate

  const rbac = guard.ctx!
  const { id } = await ctx.params
  const body = await req.json().catch(() => null)
  if (!isScopeList(body?.scopes)) return NextResponse.json({ error: SCOPE_LIST_ERROR }, { status: 400 })
  if (!Array.isArray(body.previous)) return NextResponse.json({ error: "previous must be the scopes the token had when it was read" }, { status: 400 })
  const wanted = ALL_SCOPE_IDS.filter(scope => body.scopes.includes(scope))

  const token = await prisma.apiToken.findUnique({ where: { id }, select: EDITABLE_TOKEN_SELECT })
  if (!token || !(await tenantVisibleToCaller(rbac, token.tenantId))) {
    return NextResponse.json({ error: "API token not found" }, { status: 404 })
  }
  if (token.revokedAt) {
    return NextResponse.json({ error: "A revoked token cannot be changed: delete it and create a new one" }, { status: 409 })
  }

  const before = scopesOf(token)
  if (before.length !== body.previous.length || before.some(scope => !body.previous.includes(scope))) return changedMeanwhile()

  try {
    const refusal = await addRefusal(rbac, token, wanted)
    if (refusal) return refusal
  } catch (e) {
    // Fail closed; the lookup error stays in the logs.
    console.error("[api-tokens] held-rights lookup failed:", (e as Error)?.message ?? e)
    return NextResponse.json({ error: "Unable to verify the scopes you can grant" }, { status: 503 })
  }

  try {
    const updated = await updateTokenScopes({ token, before, after: wanted, select: TOKEN_VIEW_SELECT })
    if (!updated) return changedMeanwhile()
    return NextResponse.json({ data: updated })
  } catch (e) {
    console.error("[api-tokens] scope change failed:", (e as Error)?.message ?? e)
    return NextResponse.json({ error: "Internal server error" }, { status: 500 })
  }
}

export const PATCH = withAudit({ category: "api_tokens", resourceType: "api_token", resourceParam: "id" }, handlePatch)

export const DELETE = withAudit({ category: "api_tokens", resourceType: "api_token", resourceParam: "id" }, handleDelete)
