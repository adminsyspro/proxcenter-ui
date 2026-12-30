// An account that changes hands starts afresh.
//
// A local account is run by whoever administers its tenant: they may have
// chosen its password and enrolled its second factor. When an identity
// provider takes the account over, or when it joins the provider tenant, what
// signed it in until then no longer counts: its sessions end and its local
// credentials go.
import type { Prisma } from "@prisma/client"

import { DEFAULT_TENANT_ID } from "@/lib/tenant/constants"

import { type AccountTx, withAccountLock } from "./accountLock"
import { clearUserTotp } from "./recovery"
import { revokeAllSessions } from "./sessions"

async function startAfresh(tx: AccountTx, userId: string, data: Prisma.UserUpdateInput, dropSecondFactor: boolean): Promise<void> {
  await tx.user.update({ where: { id: userId }, data })
  if (dropSecondFactor) await clearUserTotp(tx, userId)
  await tx.session.updateMany({ where: { userId, revokedAt: null }, data: { revokedAt: new Date() } })
}

/**
 * Write `data` on the account and end every session it has, in one step.
 * `dropSecondFactor` also removes the authenticator and its recovery codes.
 */
export async function handOverAccount(
  userId: string,
  data: Prisma.UserUpdateInput,
  opts: { dropSecondFactor: boolean },
): Promise<void> {
  await withAccountLock(userId, tx => startAfresh(tx, userId, data, opts.dropSecondFactor))
  // The personal kubectl accesses follow, as for every other sign-out.
  await revokeAllSessions(userId)
}

/** The refusal to attach an account whose sign-in a customer tenant controls. */
export const TENANT_IDP_ACCOUNT_ERROR = {
  error: "This account signs in through the identity provider of a customer tenant; it cannot join the provider side. Create another account.",
  code: "TENANT_IDP_ACCOUNT",
} as const

// FLAT on purpose (tsconfig strict:false breaks discriminated-union narrowing).
export type ProviderHandover = {
  /** Set when the account may not join; nothing was changed. */
  refusal: typeof TENANT_IDP_ACCOUNT_ERROR | null
  /** The sessions, the local password and the second factor were dropped. */
  credentialsReset: boolean
  /** A local account: it cannot sign in before an administrator sets a new password. */
  passwordRequired: boolean
}

const UNCHANGED: ProviderHandover = { refusal: null, credentialsReset: false, passwordRequired: false }

/** The account is already the provider's: a member of its tenant, an operator, or its service desk. */
async function isProviderAccount(tx: AccountTx, userId: string): Promise<boolean> {
  // Lazy: lib/rbac reads the principal, which imports the auth configuration.
  const { isUserProtected } = await import("@/lib/rbac")
  const { isServiceDeskAccount } = await import("@/lib/rbac/serviceDesk")
  const membership = await tx.userTenant.findUnique({
    where: { userId_tenantId: { userId, tenantId: DEFAULT_TENANT_ID } },
    select: { userId: true },
  })
  return !!membership || (await isUserProtected(userId, tx)) || (await isServiceDeskAccount(userId, tx))
}

/**
 * Give an account a place on the provider side (membership of the provider
 * tenant, service desk role), which `join` writes. An account that only
 * belonged to customer tenants is reset; one that is already the provider's is
 * left alone. The reset and the place are one step: whoever ran the account
 * until then finds it either still theirs, or out of their reach. `join` does
 * not run on a refusal.
 */
export async function handOverToProvider(userId: string, join: (tx: AccountTx) => Promise<unknown>): Promise<ProviderHandover> {
  const handover = await withAccountLock(userId, async (tx): Promise<ProviderHandover> => {
    const user = (await isProviderAccount(tx, userId)) ? null : await tx.user.findUnique({
      where: { id: userId },
      select: { authProvider: true, oidcConnectionId: true },
    })
    if (user?.oidcConnectionId && user.oidcConnectionId !== DEFAULT_TENANT_ID) {
      return { ...UNCHANGED, refusal: TENANT_IDP_ACCOUNT_ERROR }
    }
    if (user) await startAfresh(tx, userId, { password: null, updatedAt: new Date() }, true)
    await join(tx)
    return user ? { refusal: null, credentialsReset: true, passwordRequired: user.authProvider === "credentials" } : UNCHANGED
  })
  // The personal kubectl accesses follow, as for every other sign-out.
  if (handover.credentialsReset) await revokeAllSessions(userId)
  return handover
}
