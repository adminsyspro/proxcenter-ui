// The rights of an existing token (roadmap#284). Whoever edits it receives no
// secret: the rights go to the person who holds it. So a right is added only
// when the editor could grant it, as on creation, and when the account that
// answers for the token on each call holds it too; otherwise the token would
// show a right its calls are refused. What the token already carries stays
// without any check, and any right can be taken away.
import { broadPermissionChecker } from "@/lib/rbac"

import { accountReach, type Answerable } from "./creatorCheck"
import { firstUngrantableScope, holdsScope } from "./grantable"
import { providerOnlyScopeRefusal, vdcTenantScopeRefusal, type Refusal } from "./mint"
import { ALL_SCOPE_IDS, carriesScope, FLEET_SCOPE_IDS, isCreatorCheckedScope } from "./scopes"

/** What the checks read of a token row. */
export const EDITABLE_TOKEN_SELECT = {
  id: true,
  name: true,
  tenantId: true,
  scopes: true,
  connectionIds: true,
  revokedAt: true,
  createdByUserId: true,
  serviceAccountId: true,
} as const

export type EditableToken = {
  id: string
  tenantId: string
  scopes: unknown
  connectionIds: unknown
  createdByUserId: string | null
  serviceAccountId: string | null
}

export type ScopeEditor = { userId?: string; isAdmin: boolean }

const asList = (value: unknown): string[] => (Array.isArray(value) ? (value as string[]) : [])

export const scopesOf = (token: EditableToken): string[] => asList(token.scopes)

/** The scopes of `wanted` the token does not carry yet, by itself or through a whole scope. */
export function addedScopes(token: EditableToken, wanted: readonly string[]): string[] {
  return wanted.filter(scope => !carriesScope(scopesOf(token), scope))
}

/** Why a scope cannot be added to the token, or null. */
export type ScopeJudge = (scope: string) => Promise<Refusal | null>

const refuse = (status: number, error: string, scope: string): Refusal => ({ status, body: { error, scope } })

/** The judge of what `editor` may add to the token; the rights of both people are read once for all scopes. */
export async function scopeJudge(token: EditableToken, editor: ScopeEditor): Promise<ScopeJudge> {
  const { tenantId, serviceAccountId, createdByUserId } = token
  const connectionIds = Array.isArray(token.connectionIds) ? (token.connectionIds as string[]) : null
  const answersFor: Answerable = { tenantId, connectionIds, creatorUserId: serviceAccountId ?? createdByUserId, serviceAccountId }
  const reach = await accountReach(answersFor)
  const holds = broadPermissionChecker()

  /** Whether the calls of the token would pass the live check of the scope (creatorCheck.ts). */
  async function accountHolds(scope: string): Promise<boolean> {
    if (reach !== "grants") return reach === "everything"
    return holdsScope(answersFor.creatorUserId as string, tenantId, scope, connectionIds, holds)
  }

  return async scope => {
    if (connectionIds && FLEET_SCOPE_IDS.includes(scope)) {
      return refuse(400, `${scope} reaches every connection: it needs a token not restricted to connections`, scope)
    }
    const closed = providerOnlyScopeRefusal([scope], tenantId) ?? (await vdcTenantScopeRefusal([scope], tenantId))
    if (closed) return closed

    const checked = isCreatorCheckedScope(scope)
    if (!editor.isAdmin && checked) {
      // Fail closed: without a user id nothing can be proven held.
      const ungrantable = !editor.userId || (await firstUngrantableScope(editor.userId, tenantId, [scope], connectionIds, holds))
      if (ungrantable) return refuse(403, "You cannot grant a scope you do not hold", scope)
    }

    if (serviceAccountId) {
      return (await accountHolds(scope)) ? null : refuse(400, "The service account does not hold this scope: grant it a role that does first", scope)
    }
    // The plain reads of a user token follow the token alone.
    if (!checked) return null
    // A super admin passes every live check: the scope would outlive the rights of whoever added it.
    if (reach === "everything" && !editor.isAdmin && editor.userId !== createdByUserId) {
      return refuse(400, "Only the creator of this token can add this scope: rotate the token to become its creator first", scope)
    }
    return (await accountHolds(scope))
      ? null
      : refuse(400, "The creator of this token does not hold this scope: rotate the token to become its creator first", scope)
  }
}

/** The scopes the token may carry after an edit by `editor`: what it has, and what can be added. */
export async function editableScopes(token: EditableToken, editor: ScopeEditor): Promise<string[]> {
  const carried = scopesOf(token)
  const judge = await scopeJudge(token, editor)
  const editable: string[] = []
  for (const scope of ALL_SCOPE_IDS) if (carriesScope(carried, scope) || !(await judge(scope))) editable.push(scope)
  return editable
}
