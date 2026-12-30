// src/lib/auth/config.ts
import { NextAuthOptions } from "next-auth"
import CredentialsProvider from "next-auth/providers/credentials"
import type { OAuthConfig } from "next-auth/providers/oauth"

import { nanoid } from "nanoid"

import { prisma } from "@/lib/db/prisma"
import { verifyPassword, hashPassword, needsRehash, burnPasswordCheck } from "./password"
import { auditKeptForLastSuperAdmin, isExternalProvider, isLastLocalSuperAdmin, localPasswordOnExternalSignIn } from "./localLogin"
import { handOverAccount } from "./accountHandover"
import { readGroupsClaim, isLdapGroupAllowed } from "./groupMapping"
import { authenticateLdapDetailed, isLdapEnabled, getLdapConfig, syncLdapRoleAssignment } from "./ldap"
import { getOidcConfig, holdsMappedGroup, oidcSeedRoleId, syncOidcRoleAssignment, type OidcConfig } from "./oidc"
import { auditOidcLinkRefusal, auditOidcUnverifiedLink, holdsProtectedRole, isEmailVouched, oidcLinkRefusal, OIDC_GROUP_REQUIRED, OIDC_LINK_REFUSED } from "./oidcLinking"
import { connectionIdFromProvider, getOidcConnection, isTenantConnection, listActiveOidcConnections, PROVIDER_CONNECTION_ID, providerIdFor } from "./oidcConnections"
import { signInWithTenantConnection } from "./tenantOidcSignIn"
import { bindConnectionHttpOptions, connectionHttpOptions, resolveOidcMetadata, type OidcMetadata } from "./oidcMetadata"
import { isSessionTenantDisabled, loadJwtContext } from "./jwtContext"
import { createSession, credentialsUnchangedSince, evaluateSession, revokeSession, touchSession, type CredentialsUnchanged } from "./sessions"
import { sessionDurations } from "./durations"
import { beginLoginAttempt } from "./loginLockout"
import { withTotpThrottle } from "./totpThrottle"
import { isServiceAccountEmail } from "@/lib/service-accounts"

export type UserRole = "super_admin" | "admin" | "operator" | "viewer"

export interface AuthUser {
  id: string
  email: string
  name: string | null
  avatar: string | null
  role: UserRole
  authProvider: "credentials" | "ldap" | "oidc"
  tenantId: string
  /** Set only while the account still has to enroll in 2FA. */
  mustEnroll2fa?: boolean
  /** From a local sign-in to the opening of its session only: never in the token. */
  credentialsUnchanged?: CredentialsUnchanged
}

declare module "next-auth" {
  interface Session {
    user: AuthUser
  }
  interface User extends AuthUser {}
}

declare module "next-auth/jwt" {
  interface JWT {
    id: string
    /** As next-auth hands it at sign-in: its provider profile may carry neither. */
    email?: string | null
    name?: string | null
    // avatar is NOT stored in JWT to keep cookie size small
    role: UserRole
    authProvider: "credentials" | "ldap" | "oidc"
    tenantId: string
    mustEnroll2fa?: boolean
    /**
     * Server-side session row id (sessions table). Absent only on tokens
     * issued before session hardening, or when the row insert failed at
     * sign-in — both refused on the next read-path evaluation.
     */
    sid?: string
    /** When the user authenticated, epoch ms. */
    authAt?: number
  }
}

// Cookie names and the `secure` flag both live in lib/auth/cookies.ts. The
// names are static (readers must agree with the issuer); the flag is resolved
// per request in getAuthOptions(req) so a TLS reverse proxy gets `Secure`
// without the operator having to remember to edit NEXTAUTH_URL.
import {
  sessionCookieName,
  callbackUrlCookieName,
  csrfCookieName,
  envPrefersSecureCookies,
  resolveCookieSecure,
} from './cookies'

/**
 * Record why an LDAP sign-in was refused, for the administrator only (server
 * log + `login_failed` audit row). Before roadmap#38 every refusal collapsed
 * into the generic message with no trace of its cause, so a filter excluding
 * a user looked exactly like a wrong password. Never carries the password.
 */
async function logLdapRefusal(username: string, reason: string, detail?: string): Promise<void> {
  console.warn(`[ldap] sign-in refused for "${username}": ${reason}${detail ? ` (${detail})` : ""}`)
  try {
    const { audit } = await import("@/lib/audit")
    await audit({
      action: "login_failed",
      category: "auth",
      userEmail: username,
      details: { reason, provider: "ldap", ...(detail ? { detail } : {}) },
      status: "failure",
      errorMessage: reason,
    })
  } catch (e) {
    console.error("[ldap] cannot audit the refused sign-in:", e)
  }
}


/**
 * Best-effort request origin for a new session row.
 *
 * The jwt callback receives no request object, so this reads the ambient
 * request headers. headers() throws outside a request scope, hence the
 * try/catch: an unknown origin is a cosmetic loss, a thrown sign-in is not.
 */
async function requestOrigin(): Promise<{ ipAddress: string | null; userAgent: string | null }> {
  try {
    const { headers } = await import("next/headers")
    const h = await headers()
    const { clientIpFromHeaders } = await import("@/lib/net/clientIp")
    return { ipAddress: await clientIpFromHeaders(h), userAgent: h.get("user-agent") }
  } catch {
    return { ipAddress: null, userAgent: null }
  }
}

/**
 * Exact messages the `jwt` callback's READ PATH throws below (never the
 * sign-in path, which never throws). Every one is a deliberate, expected
 * refusal — a legacy cookie with no `sid`, one of `evaluateSession`'s
 * `DeadReason`s (missing/revoked/idle/absolute — see ./sessions.ts), a
 * disabled account, or a user whose every tenant is disabled — not evidence
 * of a corrupted token or a rotated NEXTAUTH_SECRET. This is an exact-match
 * Set, not a substring test, so an unrelated error that merely mentions
 * "session" cannot be swept in here.
 */
const OUR_SESSION_REFUSAL_MESSAGES = new Set<string>([
  'Session not valid: no sid on token',
  'Session not valid: missing',
  'Session not valid: revoked',
  'Session not valid: idle',
  'Session not valid: absolute',
  'Account disabled',
  'Tenant disabled',
])

function isOurSessionRefusal(code: string, metadata: unknown): metadata is Error {
  return code === 'JWT_SESSION_ERROR' && metadata instanceof Error && OUR_SESSION_REFUSAL_MESSAGES.has(metadata.message)
}

export const authOptions: NextAuthOptions = {
  cookies: {
    sessionToken: {
      name: sessionCookieName(),
      options: {
        httpOnly: true,
        sameSite: 'lax' as const,
        path: '/',
        secure: envPrefersSecureCookies(),
      },
    },
    callbackUrl: {
      name: callbackUrlCookieName(),
      options: {
        httpOnly: true,
        sameSite: 'lax' as const,
        path: '/',
        secure: envPrefersSecureCookies(),
      },
    },
    csrfToken: {
      name: csrfCookieName(),
      options: {
        httpOnly: true,
        sameSite: 'lax' as const,
        path: '/',
        secure: envPrefersSecureCookies(),
      },
    },
  },
  providers: [
    CredentialsProvider({
      id: "credentials",
      name: "Email & Password",
      credentials: {
        email: { label: "Email", type: "email" },
        password: { label: "Password", type: "password" },
        totpCode: { label: "TOTP", type: "text" },
      },
      async authorize(credentials, req) {
        if (!credentials?.email || !credentials?.password) {
          throw new Error("Email and password are required")
        }

        const email = credentials.email.toLowerCase().trim()

        // Lockout policy: a locked account or IP gets the same answer as a
        // wrong password, checked before the password so a correct guess
        // reveals nothing either.
        const attempt = await beginLoginAttempt(email, req, "credentials")
        if (attempt.locked) {
          throw new Error("Invalid credentials")
        }

        // Chercher l'utilisateur
        const user = await prisma.user.findUnique({
          where: { email },
          select: {
            id: true,
            email: true,
            password: true,
            name: true,
            avatar: true,
            role: true,
            authProvider: true,
            localLoginAllowed: true,
            enabled: true,
            totpEnabled: true,
          },
        })

        // Fonction pour logger les échecs et les compter pour le verrouillage.
        // `lockout`: "account" = compte local existant (compte + IP), "ip" =
        // pas de compte local à verrouiller (IP seule), "none" = refus après
        // une authentification réussie (non compté).
        const logFailure = async (reason: string, lockout: "account" | "ip" | "none" = "account") => {
          if (lockout !== "none") await attempt.fail(lockout === "account")
          const { audit } = await import("@/lib/audit")

          await audit({
            action: "login_failed",
            category: "auth",
            userEmail: email,
            details: { reason, provider: "credentials" },
            status: "failure",
            errorMessage: reason,
          })
        }

        if (!user) {
          await burnPasswordCheck(credentials.password)
          await logFailure("User not found", "ip")
          throw new Error("Invalid credentials")
        }

        if (!user.enabled) {
          await logFailure("Account disabled", user.password ? "account" : "ip")
          throw new Error("Account disabled")
        }

        // Vérifier le mot de passe
        if (!user.password) {
          await burnPasswordCheck(credentials.password)
          await logFailure("No local password", "ip")
          throw new Error("This account uses another authentication method")
        }

        // An OIDC or LDAP account signs in through its provider: the local
        // password left from before the conversion is refused unchecked,
        // unless it is the emergency access of the account. The last super
        // admin with a local password keeps it, so that an identity provider
        // outage never locks the instance out.
        const keepForLastSuperAdmin = isExternalProvider(user.authProvider) && !user.localLoginAllowed
          && await isLastLocalSuperAdmin(user.id)
        if (isExternalProvider(user.authProvider) && !user.localLoginAllowed && !keepForLastSuperAdmin) {
          await burnPasswordCheck(credentials.password)
          await logFailure("Local password of an SSO account", "ip")
          throw new Error("Invalid credentials")
        }

        const isValid = await verifyPassword(credentials.password, user.password)

        if (!isValid) {
          await logFailure("Incorrect password")
          throw new Error("Invalid credentials")
        }

        if (keepForLastSuperAdmin) {
          await prisma.user.update({ where: { id: user.id }, data: { localLoginAllowed: true } })
          await auditKeptForLastSuperAdmin(user.email, user.authProvider as "ldap" | "oidc")
        }

        // Before the second factor, so a 2FA user is not told "invalid code".
        if (await isSessionTenantDisabled(user.id)) {
          await logFailure("Tenant disabled", "none")
          throw new Error("Tenant disabled")
        }

        if (user.totpEnabled) {
          if (!credentials.totpCode) {
            throw new Error("TOTP_REQUIRED")
          }
          const { verifyTotpOrRecovery } = await import("@/lib/auth/verify-second-factor")
          // The floor in totpThrottle refuses the code outright after too many
          // wrong ones, whatever the lockout policy says. Both
          // outcomes get the wrong-code answer and count against the policy.
          const outcome = await withTotpThrottle(user.id, "login", () =>
            verifyTotpOrRecovery(user.id, credentials.totpCode, null),
          )
          if (outcome !== "ok") {
            await logFailure(outcome === "throttled" ? "2FA throttled" : "Invalid TOTP")
            throw new Error("Invalid credentials")
          }
        }

        // Mettre à jour last_login_at, et passer un hash d'ancien format
        // (PBKDF2) ou d'anciens paramètres en argon2id courant.
        const loginNow = new Date()
        const storedPassword = needsRehash(user.password) ? await hashPassword(credentials.password) : user.password
        // On the password that was checked only: one changed or removed in
        // between must not come back.
        const refreshed = await prisma.user.updateMany({
          where: { id: user.id, password: user.password },
          data: {
            lastLoginAt: loginNow,
            ...(storedPassword === user.password ? {} : { password: storedPassword }),
          },
        })
        if (refreshed.count === 0) {
          await logFailure("Credentials changed during the sign-in", "none")
          throw new Error("Invalid credentials")
        }

        // Safety net: ensure user has at least one tenant membership.
        // Only super admins (cross-tenant by design) get the auto-attach
        // to the provider tenant `default`. A tenant-scoped user with
        // zero memberships has been stripped of access by an admin
        // action; re-attaching them to `default` would silently elevate
        // them to provider scope. Refuse the login instead so the
        // operator sees the issue and re-assigns the user explicitly.
        const anyMembership = await prisma.userTenant.findFirst({
          where: { userId: user.id },
          select: { userId: true },
        })

        if (!anyMembership) {
          const isSuperAdmin = await prisma.rbacUserRole.findFirst({
            where: {
              userId: user.id,
              roleId: "role_super_admin",
              OR: [{ expiresAt: null }, { expiresAt: { gt: loginNow } }],
            },
            select: { id: true },
          })
          if (!isSuperAdmin) {
            await logFailure("No tenant membership", "none")
            throw new Error("Account has no tenant, contact your administrator")
          }
          await prisma.userTenant.upsert({
            where: { userId_tenantId: { userId: user.id, tenantId: "default" } },
            update: {},
            create: { userId: user.id, tenantId: "default", isDefault: true, joinedAt: loginNow },
          })
        }

        await attempt.succeed()

        return {
          id: user.id,
          email: user.email,
          name: user.name,
          avatar: user.avatar || null,
          role: user.role as UserRole,
          authProvider: "credentials",
          tenantId: "default",
          credentialsUnchanged: credentialsUnchangedSince(storedPassword),
        }
      },
    }),
    CredentialsProvider({
      id: "ldap",
      name: "LDAP / Active Directory",
      credentials: {
        username: { label: "Username", type: "text" },
        password: { label: "Password", type: "password" },
        totpCode: { label: "TOTP", type: "text" },
      },
      async authorize(credentials, req) {
        if (!credentials?.username || !credentials?.password) {
          throw new Error("Username and password are required")
        }

        // Vérifier si LDAP est activé
        if (!(await isLdapEnabled())) {
          throw new Error("LDAP authentication is not configured")
        }

        // Lockout policy, checked before the LDAP bind (see credentials above).
        const attempt = await beginLoginAttempt(credentials.username, req, "ldap")
        if (attempt.locked) {
          throw new Error("Invalid LDAP credentials")
        }

        // Authentifier via LDAP
        const outcome = await authenticateLdapDetailed(
          credentials.username,
          credentials.password
        )
        const ldapUser = outcome.user

        if (!ldapUser) {
          // Lockout: a refused bind counts against the account, a user the
          // directory does not know against the IP only, an LDAP error not at all.
          const { failure, reason, detail } = outcome as Extract<typeof outcome, { user: null }>
          if (failure !== "error") await attempt.fail(failure === "invalid_password")
          // The cause stays server-side (log + audit trail, roadmap#38): the
          // person signing in sees the same message whatever the reason.
          await logLdapRefusal(credentials.username, reason, detail)
          throw new Error("Invalid LDAP credentials")
        }

        // Check group restriction BEFORE creating/updating user
        const ldapConfigForRestriction = await getLdapConfig()
        if (ldapConfigForRestriction?.requireGroup && ldapConfigForRestriction.allowedGroups.length > 0) {
          if (!isLdapGroupAllowed(ldapUser.groups, ldapConfigForRestriction.allowedGroups)) {
            await logLdapRefusal(credentials.username, "not_in_allowed_group", `${ldapUser.dn} holds ${ldapUser.groups.length} group(s), none of them allowed`)
            throw new Error("Access denied: your LDAP account is not in an authorized group")
          }
        }

        const email = ldapUser.email.toLowerCase()
        // A service account address is never a person's (issue #1404).
        if (isServiceAccountEmail(email)) {
          await logLdapRefusal(credentials.username, "service_account", `${ldapUser.dn} carries a service account address`)
          throw new Error("Invalid LDAP credentials")
        }

        // Chercher ou créer l'utilisateur (Postgres)
        let user = await prisma.user.findUnique({
          where: { email },
          select: { id: true, email: true, name: true, role: true, enabled: true, password: true, localLoginAllowed: true, oidcConnectionId: true, authProvider: true, totpEnabled: true },
        })

        // An account a tenant's own IdP provisioned belongs to that IdP
        // (issue #1289). Binding the provider's directory to it by e-mail would
        // hand the tenant whatever the directory grants: the tenant could have
        // reserved the address of a provider employee before their first login.
        if (user?.oidcConnectionId && user.oidcConnectionId !== "default") {
          await logLdapRefusal(credentials.username, "tenant_idp_account", `${ldapUser.dn} matches an account of a tenant identity provider`)
          throw new Error("Invalid LDAP credentials")
        }

        const now = new Date()

        if (!user) {
          // Créer l'utilisateur LDAP
          const id = nanoid()
          await prisma.user.create({
            data: {
              id,
              email,
              name: ldapUser.name,
              avatar: ldapUser.avatar,
              role: "viewer",
              authProvider: "ldap",
              ldapDn: ldapUser.dn,
              enabled: true,
              createdAt: now,
              updatedAt: now,
              lastLoginAt: now,
            },
          })

          // Add new LDAP user to default tenant (idempotent on retry).
          await prisma.userTenant.upsert({
            where: { userId_tenantId: { userId: id, tenantId: "default" } },
            update: {},
            create: { userId: id, tenantId: "default", isDefault: true, joinedAt: now },
          })

          user = { id, email, name: ldapUser.name, role: "viewer", enabled: true, password: null, localLoginAllowed: false, oidcConnectionId: null, authProvider: "ldap", totpEnabled: false }
        } else {
          if (!user.enabled) {
            throw new Error("Account disabled")
          }

          // The second factor comes before any write: until it is proven, the
          // directory neither takes the account over nor gives it a role.
          if (user.totpEnabled) {
            // Before the second factor (see credentials above).
            if (await isSessionTenantDisabled(user.id)) {
              throw new Error("Tenant disabled")
            }
            if (!credentials.totpCode) {
              throw new Error("TOTP_REQUIRED")
            }
            const accountId = user.id
            const { verifyTotpOrRecovery } = await import("@/lib/auth/verify-second-factor")
            // Same always-on floor as the credentials provider above.
            const outcome = await withTotpThrottle(accountId, "login", () =>
              verifyTotpOrRecovery(accountId, credentials.totpCode, null),
            )
            if (outcome !== "ok") {
              await attempt.fail(true)
              throw new Error("Invalid LDAP credentials")
            }
          }

          // The directory now owns the account: it becomes an LDAP account and
          // its local password goes, unless it is emergency access.
          const localPassword = await localPasswordOnExternalSignIn(user, now)

          // Mettre à jour les infos LDAP, avatar et last_login_at
          const ldapData = {
            name: ldapUser.name,
            avatar: ldapUser.avatar,
            ldapDn: ldapUser.dn,
            authProvider: "ldap",
            lastLoginAt: now,
            updatedAt: now,
            ...localPassword.data,
          }
          if (!isExternalProvider(user.authProvider) || "password" in localPassword.data) {
            // First directory sign-in of a local account. A second factor that
            // is on was proven just above, by the holder of the directory
            // password: it stays.
            await handOverAccount(user.id, ldapData, { dropSecondFactor: false })
          } else {
            await prisma.user.update({ where: { id: user.id }, data: ldapData })
          }
          if (localPassword.kept === "last_super_admin" && !user.localLoginAllowed) {
            await auditKeptForLastSuperAdmin(user.email, "ldap")
          }

          // Safety net only — see credentials provider above for rationale.
          const hasAnyLdapTenant = await prisma.userTenant.findFirst({
            where: { userId: user.id },
            select: { userId: true },
          })

          if (!hasAnyLdapTenant) {
            const isSuperAdmin = await prisma.rbacUserRole.findFirst({
              where: {
                userId: user.id,
                roleId: "role_super_admin",
                OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
              },
              select: { id: true },
            })
            if (!isSuperAdmin) {
              throw new Error("Account has no tenant, contact your administrator")
            }
            await prisma.userTenant.upsert({
              where: { userId_tenantId: { userId: user.id, tenantId: "default" } },
              update: {},
              create: { userId: user.id, tenantId: "default", isDefault: true, joinedAt: now },
            })
          }
        }

        // Sync RBAC roles from LDAP groups (Postgres / Prisma). A row without a
        // scope of its own follows the role's default scope (issue #383); the
        // helper keys its delete/replace on the ldap_ id prefix so manual
        // assignments are never clobbered.
        const ldapConfig = await getLdapConfig()
        if (ldapConfig) {
          // Imported lazily for the same import cycle as the OIDC path below.
          const { addUserToTenant, removeUserFromTenant } = await import("@/lib/tenant")
          await syncLdapRoleAssignment(prisma, {
            userId: user.id,
            groups: ldapUser.groups,
            config: ldapConfig,
            now,
            newId: () => `ldap_${nanoid(12)}`,
            membership: {
              add: (userId, tenantId) => addUserToTenant(userId, tenantId),
              remove: (userId, tenantId) => removeUserFromTenant(userId, tenantId),
            },
          })
        }

        // After the group sync: it can move the user between tenants.
        if (await isSessionTenantDisabled(user.id)) {
          throw new Error("Tenant disabled")
        }

        await attempt.succeed()

        return {
          id: user.id,
          email: user.email,
          name: ldapUser.name || user.name,
          avatar: ldapUser.avatar || null,
          role: user.role as UserRole,
          authProvider: "ldap",
          tenantId: "default",
        }
      },
    }),
  ],
  callbacks: {
    async signIn({ user, account, profile }) {
      // OIDC sign-in: the provider IdP ("oidc") or a tenant's own ("oidc-<tenant>", issue #1289).
      const oidcConnectionId = connectionIdFromProvider(account?.provider)
      if (oidcConnectionId && oidcConnectionId !== PROVIDER_CONNECTION_ID) {
        const tenantConfig = profile ? await getOidcConnection(oidcConnectionId) : null
        if (!tenantConfig || !tenantConfig.enabled || !isTenantConnection(tenantConfig)) return false
        return signInWithTenantConnection({ user: user as any, profile: profile as any, config: tenantConfig })
      }

      if (oidcConnectionId === PROVIDER_CONNECTION_ID && profile) {
        const oidcConfig = await getOidcConfig()

        if (!oidcConfig || !oidcConfig.enabled) return false

        const now = new Date()
        const sub = (profile as any).sub as string
        const email = ((profile as any)[oidcConfig.claimEmail] || (profile as any).email || '').toLowerCase().trim()
        const name = (profile as any)[oidcConfig.claimName] || (profile as any).name || email
        // groups + whether the IdP actually sent an array (even empty); the
        // latter decides whether the group->role re-sync is authoritative (#442).
        const { groups, groupsClaimIsArray } = readGroupsClaim(profile as any, oidcConfig.claimGroups)

        if (!email) return false
        // A service account address is never a person's (issue #1404).
        if (isServiceAccountEmail(email)) return false

        // Checked before anything is read or written: a refused user leaves no
        // account behind, and one who lost every mapped group no longer gets in.
        if (oidcConfig.requireGroup && !holdsMappedGroup(groups, oidcConfig)) {
          await auditOidcLinkRefusal(email, "no_mapped_group", PROVIDER_CONNECTION_ID)
          return `/login?error=${OIDC_GROUP_REQUIRED}`
        }

        // Look up by (provider connection, sub) first, then by email. The
        // subject alone is not an identity: a tenant IdP may issue the same one.
        let existing = await prisma.user.findFirst({
          // A NULL connection id is a provider identity written before issue
          // #1289 (an older backup, an instance not yet upgraded): tenant
          // accounts always carry their tenant id.
          where: { oidcSub: sub, OR: [{ oidcConnectionId: PROVIDER_CONNECTION_ID }, { oidcConnectionId: null }] },
          orderBy: { oidcConnectionId: { sort: "asc", nulls: "last" } },
          select: { id: true, email: true, name: true, role: true, enabled: true, oidcSub: true, password: true, localLoginAllowed: true, authProvider: true },
        })

        const matchedByEmail = !existing

        if (!existing) {
          existing = await prisma.user.findUnique({
            where: { email },
            select: { id: true, email: true, name: true, role: true, enabled: true, oidcSub: true, password: true, localLoginAllowed: true, authProvider: true },
          })
        }

        // Set when this login created the account: the provisioning below seeds
        // a `default` membership so the account is never tenant-less, and that
        // seed has to be cleaned up if the mapping placed the user elsewhere.
        let justProvisioned = false

        if (existing) {
          if (!existing.enabled) return false

          // Found by e-mail only: binding this identity to the account is a decision, not a given.
          if (matchedByEmail) {
            const accountId = existing.id
            const refusal = await oidcLinkRefusal({
              storedSub: existing.oidcSub,
              emailVerified: (profile as any).email_verified,
              requireVerifiedEmail: oidcConfig.requireVerifiedEmail,
              idpVerifiesEmail: oidcConfig.idpVerifiesEmail,
              isProtectedAccount: () => holdsProtectedRole(accountId, now),
            })

            if (refusal) {
              await auditOidcLinkRefusal(email, refusal, PROVIDER_CONNECTION_ID)
              return `/login?error=${OIDC_LINK_REFUSED}`
            }

            // Linked although the IdP does not vouch for the address: the
            // configuration allows it, the audit trail says so.
            if (!isEmailVouched((profile as any).email_verified, oidcConfig.idpVerifiesEmail)) {
              await auditOidcUnverifiedLink(email, PROVIDER_CONNECTION_ID)
            }
          }

          // The account now belongs to the identity provider: its local
          // password goes, unless it is emergency access (see localLogin).
          const localPassword = await localPasswordOnExternalSignIn(existing, now)

          // Update existing user. The legacy users.role column is left as-is
          // (mirrors LDAP); the authoritative RBAC assignment is re-synced from
          // the current groups below (issue #383).
          const oidcData = {
            name,
            oidcSub: sub,
            oidcConnectionId: PROVIDER_CONNECTION_ID,
            lastLoginAt: now,
            updatedAt: now,
            authProvider: "oidc",
            ...localPassword.data,
          }
          const wasLocal = !isExternalProvider(existing.authProvider) || "password" in localPassword.data
          if (matchedByEmail || wasLocal) {
            // First sign-in of this identity on the account. The second factor
            // of a local account goes too, unless it guards a password kept as
            // emergency access: this sign-in never asked for it.
            await handOverAccount(existing.id, oidcData, { dropSecondFactor: wasLocal && !localPassword.kept })
          } else {
            await prisma.user.update({ where: { id: existing.id }, data: oidcData })
          }
          if (localPassword.kept === "last_super_admin" && !existing.localLoginAllowed) {
            await auditKeptForLastSuperAdmin(existing.email, "oidc")
          }

          // Safety net only — see credentials provider above for rationale.
          const hasAnyTenant = await prisma.userTenant.findFirst({
            where: { userId: existing.id },
            select: { userId: true },
          })

          if (!hasAnyTenant) {
            const isSuperAdmin = await prisma.rbacUserRole.findFirst({
              where: {
                userId: existing.id,
                roleId: "role_super_admin",
                OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
              },
              select: { id: true },
            })
            if (!isSuperAdmin) {
              throw new Error("Account has no tenant, contact your administrator")
            }
            await prisma.userTenant.upsert({
              where: { userId_tenantId: { userId: existing.id, tenantId: "default" } },
              update: {},
              create: { userId: existing.id, tenantId: "default", isDefault: true, joinedAt: now },
            })
          }

          user.id = existing.id
          user.email = existing.email
          user.name = name
          user.role = existing.role as UserRole
          user.authProvider = 'oidc'
        } else {
          // Auto-provision new user
          if (!oidcConfig.autoProvision) return false

          const id = nanoid()
          // Legacy users.role display column (the authoritative RBAC assignment
          // is created by syncOidcRoleAssignment below).
          const roleName = oidcSeedRoleId(groups, oidcConfig).replace(/^role_/, '')

          await prisma.user.create({
            data: {
              id,
              email,
              name,
              role: roleName,
              authProvider: "oidc",
              oidcSub: sub,
              oidcConnectionId: PROVIDER_CONNECTION_ID,
              enabled: true,
              createdAt: now,
              updatedAt: now,
              lastLoginAt: now,
            },
          })

          // Add user to default tenant
          await prisma.userTenant.upsert({
            where: { userId_tenantId: { userId: id, tenantId: "default" } },
            update: {},
            create: { userId: id, tenantId: "default", isDefault: true, joinedAt: now },
          })

          user.id = id
          user.email = email
          user.name = name
          user.role = roleName as UserRole
          user.authProvider = 'oidc'
          justProvisioned = true
        }

        // Re-sync the RBAC assignments from the current IdP groups on every
        // login (new or existing), mirroring the LDAP path. A mapping entry may
        // name a tenant and a vDC, so this reconciles every oidc_ row across
        // tenants and keeps membership in step; manual assignments are never
        // touched (issues #383, #940).
        //
        // lib/tenant is imported lazily: it pulls lib/auth/principal, which
        // would close an import cycle back onto this module.
        const { addUserToTenant, removeUserFromTenant } = await import("@/lib/tenant")
        await syncOidcRoleAssignment(prisma, {
          userId: user.id,
          groups,
          config: oidcConfig,
          now,
          newId: () => `oidc_${nanoid(12)}`,
          groupsClaimIsArray,
          membership: {
            add: (userId, tenantId) => addUserToTenant(userId, tenantId),
            remove: (userId, tenantId) => removeUserFromTenant(userId, tenantId),
          },
        })

        // A brand new account mapped only into customer tenants would otherwise
        // stay a member of the provider tenant with no role there, i.e. a ghost
        // in its member list. removeUserFromTenant keeps its own guards, so a
        // user this would leave tenant-less simply keeps the seed.
        if (justProvisioned) {
          const roleInDefault = await prisma.rbacUserRole.findFirst({
            where: {
              userId: user.id,
              tenantId: "default",
              OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
            },
            select: { id: true },
          })
          if (!roleInDefault) {
            try {
              await removeUserFromTenant(user.id, "default")
            } catch (e: any) {
              console.warn(`[oidc] keeping the default membership of ${user.id}: ${e?.message || e}`)
            }
          }
        }

        // Same refusal as a disabled account above (the local providers throw
        // "Tenant disabled" from authorize instead).
        if (await isSessionTenantDisabled(user.id)) return false
      }

      return true
    },
    async jwt({ token, user, account }) {
      // ---- SIGN-IN PATH -------------------------------------------------
      // callbacks.jwt runs here from core/routes/callback.js:397-413, which
      // has NO try/catch around it. Anything thrown below is a 500 on login
      // for every user. This branch must therefore swallow every error.
      if (user) {
        token.id = user.id
        token.email = user.email
        token.name = user.name
        // Don't store avatar in JWT to keep cookie size small
        // Avatar will be fetched from DB in session callback
        token.role = user.role
        const viaOidc = connectionIdFromProvider(account?.provider) !== null
        token.authProvider = viaOidc ? 'oidc' : user.authProvider

        try {
          const origin = await requestOrigin()
          // The id_token is kept for RP-initiated logout: without an
          // id_token_hint the IdP either refuses to end its own session or asks
          // the user to confirm, and the local sign-out alone leaves the SSO
          // session standing. It goes on the session ROW, never in the cookie:
          // with group claims it weighs several KB, and a cookie that size is
          // rejected on the HTTP/1.1 upgrade the consoles open (the same
          // request rides HTTP/2 everywhere else, where HPACK hides it).
          token.sid = await createSession({
            userId: user.id,
            ...origin,
            idToken: viaOidc ? (account?.id_token ?? null) : null,
            ...(user.credentialsUnchanged ? { credentialsUnchanged: user.credentialsUnchanged } : {}),
          })
          token.authAt = Date.now()
        } catch (e: any) {
          // No sid means the next read-path evaluation refuses this token, so
          // the user is asked to sign in again. That is the safe outcome; a
          // 500 here would deny everyone.
          console.error('[auth-session] could not create the session row:', e?.message ?? e)
        }

        try {
          const ctx = await loadJwtContext(user.id, null)
          token.tenantId = ctx.tenantId
          token.mustEnroll2fa = ctx.mustEnroll2fa
        } catch {
          token.tenantId = token.tenantId || 'default'
          token.mustEnroll2fa = false
        }

        return token
      }

      // ---- READ PATH ----------------------------------------------------
      // Reached from core/routes/session.js:53, which IS wrapped in a
      // try/catch that calls sessionStore.clean(). Throwing here therefore
      // clears the cookie and makes getServerSession return null, which is
      // exactly the refusal we want, on every guarded route, with no
      // call-site changes.
      if (!token.id) return token

      const sid = token.sid ?? null
      if (!sid) {
        // A token with no sid predates session hardening (or its row insert
        // failed at sign-in): no row can vouch for it, so refuse without a
        // database read. This is the intended one-off reconnection at deploy,
        // and it must hold even while the database is unreachable — the
        // fail-open below only protects sessions that were once valid.
        throw new Error('Session not valid: no sid on token')
      }

      let ctx
      try {
        ctx = await loadJwtContext(token.id, sid)
      } catch (e: any) {
        // FAIL OPEN, deliberately: a Postgres outage already breaks every
        // route (they all need the DB, including to decrypt the PVE token),
        // so refusing buys no security and only causes a reconnection storm
        // when the database comes back. Logged loudly on purpose.
        console.error('[auth-session] validity check unavailable, allowing:', e?.message ?? e)
        return token
      }

      if (!ctx.enabled) {
        throw new Error('Account disabled')
      }

      // Every tenant of the user is disabled (roadmap#79). With one left, the
      // session moves to it (loadJwtContext). Disabling a tenant also revokes
      // the sessions running in it (updateTenant); this covers the rest.
      if (!ctx.tenantEnabled) {
        throw new Error('Tenant disabled')
      }

      const verdict = evaluateSession(ctx.session)
      if (!verdict.alive) {
        // Cast: tsconfig has strict:false, which disables discriminated-union
        // narrowing, so `verdict.reason` does not typecheck on its own.
        const { reason } = verdict as { alive: false; reason: string }
        throw new Error(`Session not valid: ${reason}`)
      }

      // A 2FA requirement that appeared during this session (per-user flag,
      // super_admin policy switched on or super_admin role granted, TOTP
      // cleared by an admin) ends it (roadmap#280). Route handlers cannot
      // re-issue the cookie, so the proxy would keep reading the old value
      // and the routes that do not check it themselves would keep answering.
      // The next sign-in sends the user to enrollment.
      if (ctx.mustEnroll2fa && !token.mustEnroll2fa) {
        try {
          await revokeSession(sid, token.id as string)
        } catch (e: any) {
          console.warn('[auth-session] revoke on 2FA requirement failed:', e?.message ?? e)
        }
        throw new Error('Session not valid: 2FA enrollment required')
      }

      token.tenantId = ctx.tenantId
      token.mustEnroll2fa = ctx.mustEnroll2fa
      if (!token.authAt && ctx.session) token.authAt = ctx.session.createdAt.getTime()

      // Throttled inside touchSession using the row we already read.
      try {
        await touchSession(sid, new Date(), ctx.session)
      } catch (e: any) {
        console.warn('[auth-session] lastSeenAt refresh failed:', e?.message ?? e)
      }

      return token
    },
    async session({ session, token }) {
      // Fetch avatar from DB instead of storing in JWT (avoids large cookies)
      let avatar: string | null = null
      try {
        const user = await prisma.user.findUnique({
          where: { id: token.id as string },
          select: { avatar: true },
        })
        avatar = user?.avatar || null
      } catch (e) {
        // Ignore DB errors for avatar fetch
      }

      session.user = {
        id: token.id as string,
        email: token.email as string,
        name: token.name as string | null,
        avatar,
        role: token.role as UserRole,
        authProvider: token.authProvider as "credentials" | "ldap" | "oidc",
        tenantId: (token.tenantId as string) || 'default',
        // Refreshed from the database on every read by the jwt callback above.
        // The permission checks refuse a session that carries it.
        ...(token.mustEnroll2fa ? { mustEnroll2fa: true } : {}),
      }

      return session
    },
  },
  events: {
    async signIn({ user }) {
      // Repair accounts created while the Community super-admin grant was
      // wrongly withheld (issue #755): Community hides the role picker, so
      // without this the operator has no way to give them any right at all.
      // No-op on every other installation, and on any user who already holds
      // a grant. Never allowed to block a login that already succeeded.
      try {
        const { backfillCommunitySuperAdmin } = await import("@/lib/auth/communitySuperAdmin")
        await backfillCommunitySuperAdmin(user.id)
      } catch (e) {
        console.error("[auth] Community super-admin backfill failed:", e)
      }

      // Audit login réussi
      const { audit } = await import("@/lib/audit")

      await audit({
        action: "login",
        category: "auth",
        userId: user.id,
        userEmail: user.email || undefined,
        details: { provider: (user as any).authProvider || "credentials" },
        status: "success",
      })
    },
    async signOut({ token }) {
      // Without this the row stays alive until its idle or absolute timeout,
      // so a cookie captured before sign-out keeps working (roadmap#80).
      // Local, LDAP and OIDC sign-outs (federatedSignOut included) all land
      // here. A failure must not block the sign-out itself.
      if (token?.sid && token?.id) {
        try {
          await revokeSession(token.sid as string, token.id as string)
        } catch (e: any) {
          console.error('[auth-session] could not revoke the session at sign-out:', e?.message ?? e)
        }
      }

      // Audit logout
      const { audit } = await import("@/lib/audit")

      await audit({
        action: "logout",
        category: "auth",
        userId: token?.id as string,
        userEmail: token?.email as string,
        status: "success",
      })
    },
  },
  pages: {
    signIn: "/login",
    error: "/login",
  },
  // Every idle timeout, absolute-cap expiry, revocation, and pre-branch
  // cookie surfaces as a JWT_SESSION_ERROR (next-auth core/routes/session.js
  // catches the jwt callback's throw, calls sessionStore.clean(), logs, and
  // returns an empty body). next-auth's default logger prints those at
  // `error` level with a full stack — indistinguishable from a genuine
  // decode failure (corrupted token, changed NEXTAUTH_SECRET), so the real
  // signal drowns in routine noise. Only OUR own refusals (matched exactly
  // above) are downgraded to one quiet info line with no stack; everything
  // else falls through untouched.
  //
  // It cannot delegate to next-auth's real default logger: `next-auth/utils
  // /logger` is not a published subpath (its package.json `exports` map
  // omits it; `require("next-auth/utils/logger")` throws
  // ERR_PACKAGE_PATH_NOT_EXPORTED). An earlier version of this reproduced
  // that default's `formatError` inline (Error -> {message, stack, name}),
  // but that reformatting only special-cased a bare Error: for the several
  // codes next-auth reports with an ENVELOPE object — OAUTH_CALLBACK_ERROR,
  // OAUTH_CALLBACK_HANDLER_ERROR, OAUTH_PARSE_PROFILE_ERROR,
  // SIGNIN_OAUTH_ERROR, SIGNIN_EMAIL_ERROR — it discarded every sibling key
  // (providerId, error_description, the raw OAuthProfile, ...) and kept only
  // the nested `.error`. That is exactly the OIDC diagnostic detail this app
  // needs when SSO breaks, so instead of rebuilding next-auth's formatting,
  // log the metadata exactly as received: `console.error` already renders a
  // bare Error with its message and stack, and renders an envelope object
  // with every one of its fields, so nothing can be dropped because nothing
  // is reconstructed. The cosmetic difference from next-auth's own default
  // shape is an acceptable trade for never losing a diagnostic field.
  logger: {
    error(code, metadata) {
      if (isOurSessionRefusal(code, metadata)) {
        console.info('[auth-session] session refused, cookie cleared:', metadata.message)
        return
      }

      console.error(`[next-auth][error][${code}]`, metadata)
    },
  },
  session: {
    strategy: "jwt",
    // Derived from SESSION_ABSOLUTE_TIMEOUT (default 7 days) so the cookie
    // cannot outlive the session. This is only the second barrier: the row in
    // `sessions` is what actually decides, since a JWT's exp is frozen at
    // encoding time. Evaluated once at module load, which is correct: the
    // environment is fixed when the process starts.
    //
    // updateAge is intentionally absent: next-auth only reads it in the
    // database branch (core/routes/session.js:109, inside the else), so with
    // strategy "jwt" it did nothing. lastSeenAt throttling is ours.
    maxAge: Math.ceil(sessionDurations().absoluteMs / 1000),
  },
  secret: process.env.NEXTAUTH_SECRET || "build-time-placeholder",
}

/**
 * Returns authOptions with OIDC included when configured, and with the cookie
 * `secure` flag resolved against THIS request's transport.
 *
 * `req` is optional: getServerSession(authOptions) callers only read the JWT
 * and never issue a cookie, so they do not need it. The NextAuth route handler
 * does issue cookies, and passes it.
 */
export async function getAuthOptions(req?: Request): Promise<NextAuthOptions> {
  const secure = resolveCookieSecure(req?.headers)

  const withSecure = (opts: NextAuthOptions): NextAuthOptions => ({
    ...opts,
    cookies: {
      sessionToken: {
        name: sessionCookieName(),
        options: { ...opts.cookies!.sessionToken!.options, secure },
      },
      callbackUrl: {
        name: callbackUrlCookieName(),
        options: { ...opts.cookies!.callbackUrl!.options, secure },
      },
      csrfToken: {
        name: csrfCookieName(),
        options: { ...opts.cookies!.csrfToken!.options, secure },
      },
    },
  })

  // One provider per live connection: the provider IdP keeps "oidc", each
  // tenant IdP gets "oidc-<tenant>" and so its own callback URL (issue #1289).
  // A tenant IdP is registered only for the request that addresses it: NextAuth
  // answers /api/auth/providers with every registered provider, unauthenticated,
  // and that list must not enumerate the provider's customers.
  const addressed = addressedProviderId(req)
  const connections = (await listActiveOidcConnections()).filter(
    c => !isTenantConnection(c) || providerIdFor(c.id) === addressed,
  )
  if (connections.length === 0) return withSecure(authOptions)

  // Endpoints are only needed by the request that signs in through, or comes
  // back from, that provider: every other request (session reads, the provider
  // list) registers it by name, without contacting the IdP.
  const providers = await Promise.all(
    connections.map(async c => {
      if (providerIdFor(c.id) !== addressed) return buildOidcProvider(c, null)
      try {
        return buildOidcProvider(c, await resolveOidcMetadata(c))
      } catch (e: any) {
        // Still registered: NextAuth then reports the sign-in error rather
        // than an unknown provider.
        console.error(`[oidc] discovery failed for connection ${c.id}:`, e?.message || e)
        return buildOidcProvider(c, null)
      }
    }),
  )

  return withSecure({ ...authOptions, providers: [...authOptions.providers, ...providers] })
}

/** The provider a NextAuth sign-in or callback request names, if any. */
function addressedProviderId(req?: Request): string | null {
  if (!req) return null
  let pathname: string
  try {
    pathname = new URL(req.url).pathname
  } catch {
    return null
  }
  const match = /\/api\/auth\/(?:signin|callback)\/([^/]+)$/.exec(pathname)
  if (!match) return null
  try {
    return decodeURIComponent(match[1])
  } catch {
    return null
  }
}

/**
 * NextAuth OAuth provider for one OIDC connection. Without metadata, the
 * provider is only named (listed, never used for a flow on this request).
 *
 * No `wellKnown` and no `httpOptions`: NextAuth would apply them as
 * openid-client's process-wide defaults, which concurrent sign-ins through
 * different connections race on (issue #1289). The endpoints come from our own
 * discovery and the connection's HTTP options are set on its own client and
 * issuer, inside the token exchange (see oidcMetadata.ts).
 */
export function buildOidcProvider(oidcConfig: OidcConfig, metadata: OidcMetadata | null): OAuthConfig<any> {
  const base = {
    id: providerIdFor(oidcConfig.id),
    name: oidcConfig.providerName || 'SSO',
    type: 'oauth' as const,
    clientId: oidcConfig.clientId,
    clientSecret: oidcConfig.clientSecret || '',
    idToken: true,
    // PKCE (S256) on every connection (issue #1481): an IdP client that
    // requires it refuses an authorization request without a code challenge,
    // and one that does not ignores it (RFC 7636).
    checks: ['pkce', 'state'] as any,
    allowDangerousEmailAccountLinking: true,
    profile(profile: any) {
      return {
        id: profile.sub,
        email: profile[oidcConfig.claimEmail] || profile.email,
        name: profile[oidcConfig.claimName] || profile.name,
        avatar: profile.picture || null,
        role: 'viewer' as UserRole,
        authProvider: 'oidc' as const,
        tenantId: oidcConfig.tenantId,
      }
    },
  }
  if (!metadata) return { ...base, authorization: { params: { scope: oidcConfig.scopes } } }

  // Discovery, token exchange and keys are requests of this server: through
  // the connection's outbound proxy when one is set (roadmap#78), through the
  // strict agent for a self-service tenant, with a 10 s budget.
  const httpOptions = connectionHttpOptions(oidcConfig)
  return {
    ...base,
    // Also what openid-client compares the id_token `iss` claim with.
    issuer: metadata.issuer,
    authorization: { url: metadata.authorization_endpoint, params: { scope: oidcConfig.scopes } },
    token: {
      url: metadata.token_endpoint,
      async request({ client, params, checks, provider }: any) {
        bindConnectionHttpOptions(client, httpOptions)
        const tokens = await client.callback(provider.callbackUrl, params, checks)
        return { tokens }
      },
    },
    userinfo: metadata.userinfo_endpoint ? { url: metadata.userinfo_endpoint } : undefined,
    jwks_endpoint: metadata.jwks_uri,
  } as OAuthConfig<any>
}
