// src/app/api/v1/auth/oidc/route.ts
import { NextResponse } from "next/server"

import {
  ALL_PUBLISHED_TENANTS,
  DEFAULT_TENANT_ID,
  groupMappingError,
  normalizeGroupGrantMapping,
  pickRowExtras,
  REQUIRE_GROUP_NEEDS_MAPPING,
  normalizeMappingStrategy,
  protectedRoleTargets,
  type GroupGrant,
  type MappingRowExtras,
} from "@/lib/auth/groupMapping"
import { checkProxyUrl, environmentProxyDisplay } from "@/lib/auth/oidcProxy"
import { prisma } from "@/lib/db/prisma"
import { encryptSecret } from "@/lib/crypto/secret"
import { secretRetypeBody } from "@/lib/crypto/savedSecret"
import { keptOidcSecrets, OIDC_SAVED_SECRETS_SELECT } from "@/lib/auth/oidcSavedSecrets"
import { getRBACContext, PERMISSIONS, PROTECTED_ROLE_IDS, PROVIDER_ONLY_ROLE_IDS } from "@/lib/rbac"
import { toRoleId } from "@/lib/auth/oidc"
import { roleHasSensitiveNicPermissions } from "@/lib/rbac/nicPermissions"
import { isRoleAvailableInTenant } from "@/lib/rbac/rolePublication"
import { requireProviderAdmin } from "@/lib/tenant/providerGuard"
import { withAudit } from "@/lib/audit/withAudit"

export const runtime = "nodejs"

function stripTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value[end - 1] === "/") end--
  return value.slice(0, end)
}

/**
 * Origin the server uses when it builds URLs for the IdP. Served to the form so
 * the URLs it tells the admin to register are the ones we actually send, even
 * when NEXTAUTH_URL differs from the host the browser is on.
 */
function appOrigin(req: Request): string {
  const configured = process.env.NEXTAUTH_URL
  if (configured) return stripTrailingSlashes(configured)
  try {
    return new URL(req.url).origin
  } catch {
    return ""
  }
}

// GET /api/v1/auth/oidc — fetch the singleton OIDC config
export async function GET(req: Request) {
  try {
    // The row is platform-wide (id "default") and the answer lists every
    // tenant and vDC: provider tenant only, not just admin.settings.
    const denied = await requireProviderAdmin(PERMISSIONS.ADMIN_SETTINGS)
    if (denied) return denied

    const config = await prisma.oidcConfig.findUnique({ where: { id: "default" } })

    if (!config) {
      return NextResponse.json({
        data: {
          enabled: false,
          provider_name: "SSO",
          issuer_url: "",
          client_id: "",
          scopes: "openid profile email",
          authorization_url: "",
          token_url: "",
          userinfo_url: "",
          claim_email: "email",
          claim_name: "name",
          claim_groups: "groups",
          auto_provision: true,
          default_role: "viewer",
          show_local_login: true,
          force_sso_redirect: false,
          require_verified_email: true,
          idp_verifies_email: false,
          require_group: false,
          // Frontend expects a string here (it does JSON.parse with a string|object guard).
          group_role_mapping: "[]",
          group_mapping_strategy: "first_match",
          hasClientSecret: false,
          proxy_url: "",
          proxy_username: "",
          proxy_bypass: "",
          hasProxyPassword: false,
          env_proxy: environmentProxyDisplay(),
          tenants: await listMappingTenants(),
          vdcs: await listMappingVdcs(),
          app_origin: appOrigin(req),
        },
      })
    }

    // Always answer the entry-list shape, whatever the row holds: a config
    // written before v1.5 is still a flat { group: role } object and must reach
    // the form as entries so a save does not silently rewrite it.
    const groupRoleMappingStr = JSON.stringify(
      toWireEntries(normalizeGroupGrantMapping(config.groupRoleMapping)),
    )

    return NextResponse.json({
      data: {
        enabled: config.enabled,
        provider_name: config.providerName || "SSO",
        issuer_url: config.issuerUrl || "",
        client_id: config.clientId || "",
        scopes: config.scopes || "openid profile email",
        authorization_url: config.authorizationUrl || "",
        token_url: config.tokenUrl || "",
        userinfo_url: config.userinfoUrl || "",
        claim_email: config.claimEmail || "email",
        claim_name: config.claimName || "name",
        claim_groups: config.claimGroups || "groups",
        auto_provision: config.autoProvision,
        default_role: config.defaultRole || "viewer",
        show_local_login: config.showLocalLogin,
        force_sso_redirect: config.forceSsoRedirect,
        require_verified_email: config.requireVerifiedEmail,
        idp_verifies_email: config.idpVerifiesEmail,
        require_group: config.requireGroup,
        group_role_mapping: groupRoleMappingStr,
        group_mapping_strategy: normalizeMappingStrategy(config.groupMappingStrategy),
        hasClientSecret: !!config.clientSecretEnc,
        proxy_url: config.proxyUrl || "",
        proxy_username: config.proxyUsername || "",
        proxy_bypass: config.proxyBypass || "",
        hasProxyPassword: !!config.proxyPasswordEnc,
        // Shown as the fallback when the proxy field is left empty, without
        // the credentials HTTPS_PROXY may carry.
        env_proxy: environmentProxyDisplay(),
        tenants: await listMappingTenants(),
        vdcs: await listMappingVdcs(),
        app_origin: appOrigin(req),
      },
    })
  } catch (error: any) {
    console.error("Error GET OIDC config:", error)
    return NextResponse.json({ error: error?.message || "Server error" }, { status: 500 })
  }
}

// ---------------------------------------------------------------------------
// Tenant / vDC aware group mapping
// ---------------------------------------------------------------------------
//
// The picker lists are served from THIS route rather than fetched separately by
// the form: /api/v1/tenants gates on ADMIN_TENANTS while this tab only requires
// ADMIN_SETTINGS, so an admin allowed to configure SSO would otherwise get an
// empty tenant list and no way to tell why.

type WireEntry = { group: string; tenant: string; vdc: string; role: string } & MappingRowExtras

/** Grant entries in the shape the config form posts and reads back. */
function toWireEntries(grants: readonly GroupGrant[]): WireEntry[] {
  return grants.map(g => ({
    group: g.group,
    tenant: g.tenantId,
    vdc: g.vdcId || "",
    role: g.role,
    ...pickRowExtras(g),
  }))
}

async function listMappingTenants() {
  const rows = await prisma.tenant.findMany({
    select: { id: true, name: true, slug: true },
    orderBy: { name: "asc" },
  })
  return rows
}

async function listMappingVdcs() {
  const rows = await prisma.vdc.findMany({
    select: { id: true, tenantId: true, name: true, slug: true },
    orderBy: { name: "asc" },
  })
  return rows
}

/**
 * Reject a mapping that points at something which does not exist: a typo in a
 * tenant id, or a vDC that was deleted or moved, would otherwise only surface
 * at someone's next login as a silently dropped grant.
 */
// Returns the error message, or null when every target resolves. A plain
// nullable string rather than a discriminated union: tsconfig runs with
// strict:false, which does not narrow `{ ok: true } | { ok: false, error }`.
/**
 * The rules a manual assignment obeys (lib/rbac/assignmentGuards), applied to
 * the mapping: a provider-only role stays in the provider tenant, a custom role
 * reaches a customer tenant only when published there, "all published tenants"
 * needs a catalogue role, and NIC identity rights come from a super admin
 * (ui#1336). Unknown roles are left to the login sync, which degrades them.
 */
async function validateGrantRoles(
  grants: readonly GroupGrant[],
  callerIsSuperAdmin: () => Promise<boolean>,
): Promise<{ error: string; status: number } | null> {
  const roleIds = [...new Set(grants.map(g => toRoleId(g.role)))]
  if (roleIds.length === 0) return null
  const roles = await prisma.rbacRole.findMany({
    where: { id: { in: roleIds } },
    select: {
      id: true,
      name: true,
      isSystem: true,
      tenantId: true,
      audience: true,
      publishAll: true,
      publications: { select: { tenantId: true } },
      permissions: { select: { permissionId: true } },
    },
  })
  const byId = new Map(roles.map(r => [r.id, r]))
  // The caller is looked up only when a mapped role carries NIC identity rights.
  const nicRole = roleIds.map(id => byId.get(id)).find(r => !!r && roleHasSensitiveNicPermissions(r))
  if (nicRole && !(await callerIsSuperAdmin())) {
    return { error: `Only a super admin can map ${nicRole.name}: it grants NIC identity permissions`, status: 403 }
  }
  const tenantOnly: readonly string[] = [...PROVIDER_ONLY_ROLE_IDS, ...PROTECTED_ROLE_IDS]
  for (const grant of grants) {
    const roleId = toRoleId(grant.role)
    const role = byId.get(roleId)
    if (!role) continue
    if (grant.tenantId === ALL_PUBLISHED_TENANTS) {
      if (role.audience !== "service_desk" && role.audience !== "tenant") {
        return { error: `${role.name} is not published to tenants, it cannot target every published tenant`, status: 400 }
      }
      continue
    }
    if (grant.tenantId !== DEFAULT_TENANT_ID && tenantOnly.includes(roleId)) {
      return { error: `${role.name} can only be mapped in the provider tenant`, status: 400 }
    }
    if (!isRoleAvailableInTenant(role, grant.tenantId)) {
      return { error: `${role.name} is not published to tenant ${grant.tenantId}`, status: 400 }
    }
  }
  return null
}

async function validateGrantTargets(grants: readonly GroupGrant[]): Promise<string | null> {
  if (grants.some(g => g.tenantId === ALL_PUBLISHED_TENANTS && g.vdcId)) {
    return "A mapping to every published tenant cannot name a vDC"
  }
  const tenantIds = [...new Set(grants.map(g => g.tenantId).filter(id => id !== ALL_PUBLISHED_TENANTS))]
  if (tenantIds.length > 0) {
    const known = await prisma.tenant.findMany({
      where: { id: { in: tenantIds } },
      select: { id: true },
    })
    const knownIds = new Set(known.map(t => t.id))
    const missing = tenantIds.find(id => !knownIds.has(id))
    if (missing) return `Unknown tenant in group mapping: ${missing}`
  }

  const vdcIds = [...new Set(grants.map(g => g.vdcId).filter((id): id is string => !!id))]
  if (vdcIds.length === 0) return null

  const vdcs = await prisma.vdc.findMany({
    where: { id: { in: vdcIds } },
    select: { id: true, tenantId: true },
  })
  const byId = new Map(vdcs.map(v => [v.id, v.tenantId]))
  for (const grant of grants) {
    if (!grant.vdcId) continue
    const ownerTenant = byId.get(grant.vdcId)
    if (!ownerTenant) {
      return `Unknown vDC in group mapping: ${grant.vdcId}`
    }
    if (ownerTenant !== grant.tenantId) {
      return `vDC ${grant.vdcId} belongs to tenant ${ownerTenant}, not ${grant.tenantId}`
    }
  }
  return null
}

// PUT /api/v1/auth/oidc — save the singleton OIDC config (insert or update)
async function handlePut(req: Request) {
  try {
    const denied = await requireProviderAdmin(PERMISSIONS.ADMIN_SETTINGS)
    if (denied) return denied

    const body = await req.json()

    const {
      enabled,
      provider_name,
      issuer_url,
      client_id,
      client_secret,
      scopes,
      authorization_url,
      token_url,
      userinfo_url,
      claim_email,
      claim_name,
      claim_groups,
      auto_provision,
      default_role,
      show_local_login,
      force_sso_redirect,
      require_verified_email,
      idp_verifies_email,
      require_group,
      group_role_mapping,
      group_mapping_strategy,
      proxy_url,
      proxy_username,
      proxy_password,
      proxy_bypass,
    } = body

    if (enabled) {
      if (!issuer_url) {
        return NextResponse.json({ error: "Issuer URL is required" }, { status: 400 })
      }
      if (!client_id) {
        return NextResponse.json({ error: "Client ID is required" }, { status: 400 })
      }
    }

    // Anti-lockout: hiding the local form or auto-redirecting to the IdP only
    // makes sense when SSO works. When OIDC is off, coerce both back to safe
    // values so the local form can never be hidden without a working SSO (and
    // so disabling OIDC never gets rejected for carrying stale flags).
    const persistShowLocalLogin = enabled ? show_local_login !== false : true
    const persistForceSsoRedirect = enabled ? !!force_sso_redirect : false

    const mappingError = groupMappingError(group_role_mapping)
    if (mappingError) return NextResponse.json({ error: mappingError }, { status: 400 })
    const grants = normalizeGroupGrantMapping(group_role_mapping)

    // Requiring a mapped group with no mapping at all would refuse every SSO
    // sign-in, the administrator saving it included.
    if (require_group === true && grants.length === 0) {
      return NextResponse.json({ error: REQUIRE_GROUP_NEEDS_MAPPING }, { status: 400 })
    }

    // Same rule as POST /rbac/assignments: only a super admin hands out the
    // wildcard roles. Through SSO the grant lands on whoever the IdP sends
    // next, so a provider admin saving such a mapping would mint super admins.
    // Checked before the target lookup: who may save comes before what is saved.
    const protectedRoles = protectedRoleTargets([default_role, ...grants.map(g => g.role)])
    if (protectedRoles.length > 0) {
      const ctx = await getRBACContext()
      if (!ctx?.isAdmin) {
        return NextResponse.json(
          { error: `Only a super admin can set ${protectedRoles.join(", ")} as the SSO default role or a group mapping target` },
          { status: 403 },
        )
      }
    }

    const targetError = await validateGrantTargets(grants)
    if (targetError) {
      return NextResponse.json({ error: targetError }, { status: 400 })
    }
    const roleError = await validateGrantRoles(grants, async () => !!(await getRBACContext())?.isAdmin)
    if (roleError) {
      return NextResponse.json({ error: roleError.error }, { status: roleError.status })
    }

    const rawProxyUrl = typeof proxy_url === "string" ? proxy_url.trim() : ""
    let proxyUrl: string | null = null
    if (rawProxyUrl) {
      const checked = checkProxyUrl(rawProxyUrl)
      if (checked.error !== undefined) return NextResponse.json({ error: checked.error }, { status: 400 })
      proxyUrl = checked.url
    }
    // Credentials only mean something with a proxy: clearing the URL clears them.
    const proxyUsername = proxyUrl && typeof proxy_username === "string" && proxy_username.trim() ? proxy_username.trim() : null
    const proxyBypass = typeof proxy_bypass === "string" && proxy_bypass.trim() ? proxy_bypass.trim() : null

    const now = new Date()
    const baseData = {
      enabled: !!enabled,
      providerName: provider_name || "SSO",
      issuerUrl: issuer_url || "",
      clientId: client_id || "",
      scopes: scopes || "openid profile email",
      authorizationUrl: authorization_url || null,
      tokenUrl: token_url || null,
      userinfoUrl: userinfo_url || null,
      claimEmail: claim_email || "email",
      claimName: claim_name || "name",
      claimGroups: claim_groups || "groups",
      autoProvision: !!auto_provision,
      defaultRole: default_role || "viewer",
      showLocalLogin: persistShowLocalLogin,
      forceSsoRedirect: persistForceSsoRedirect,
      // Omitted from an older client: the stored choice is kept (and a new
      // configuration gets the strict default from the column).
      ...(typeof require_verified_email === "boolean" ? { requireVerifiedEmail: require_verified_email } : {}),
      ...(typeof idp_verifies_email === "boolean" ? { idpVerifiesEmail: idp_verifies_email } : {}),
      ...(typeof require_group === "boolean" ? { requireGroup: require_group } : {}),
      groupRoleMapping: grants,
      groupMappingStrategy: normalizeMappingStrategy(group_mapping_strategy),
      proxyUrl,
      proxyUsername,
      proxyBypass,
      updatedAt: now,
    }

    // The secrets left blank are kept for the servers they were saved for.
    const saved = await prisma.oidcConfig.findUnique({
      where: { id: "default" },
      select: OIDC_SAVED_SECRETS_SELECT,
    })
    const kept = keptOidcSecrets(saved, { ...baseData, clientSecretTyped: !!client_secret, proxyPasswordTyped: !!proxy_password })
    if (kept === "retype") return NextResponse.json(secretRetypeBody(), { status: 400 })

    // Same pattern as LDAP: only overwrite the encrypted client secret when
    // a fresh value is submitted, so the form blank-by-default UX preserves
    // the existing secret on every save that doesn't rotate it.
    const update: Record<string, unknown> = { ...baseData, ...kept }
    const create: Record<string, unknown> = {
      id: "default",
      ...baseData,
      createdAt: now,
      clientSecretEnc: null as string | null,
    }
    if (client_secret) {
      const enc = encryptSecret(client_secret)
      update.clientSecretEnc = enc
      create.clientSecretEnc = enc
    }
    // Same keep-unless-retyped rule for the proxy password, dropped with the
    // username it belongs to.
    if (!proxyUsername) {
      update.proxyPasswordEnc = null
    } else if (proxy_password) {
      const enc = encryptSecret(String(proxy_password))
      update.proxyPasswordEnc = enc
      create.proxyPasswordEnc = enc
    }

    await prisma.oidcConfig.upsert({
      where: { id: "default" },
      update,
      create: create as any,
    })

    const { audit } = await import("@/lib/audit")
    await audit({
      action: "update",
      category: "settings",
      resourceType: "oidc_config",
      resourceId: "default",
      resourceName: "OIDC/SSO configuration",
      details: {
        enabled,
        issuer_url: issuer_url || null,
        client_id: client_id || null,
        clientSecretChanged: !!client_secret,
        ...(typeof require_group === "boolean" ? { require_group } : {}),
        proxy_url: proxyUrl,
        proxyPasswordChanged: !!(proxyUsername && proxy_password),
      },
      status: "success",
    })

    return NextResponse.json({ success: true })
  } catch (error: any) {
    console.error("Error PUT OIDC config:", error)
    return NextResponse.json({ error: error?.message || "Server error" }, { status: 500 })
  }
}

export const PUT = withAudit({ category: "settings", resourceType: "oidc" }, handlePut)
