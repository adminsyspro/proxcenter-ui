/**
 * Shared pieces of the portal, realm and VDI user admin routes (roadmap#285):
 * body schemas, key and CIDR validation, the shapes sent to the UI.
 *
 * A portal is infrastructure that serves several tenants: only the provider
 * tenant pairs one. Realms and desktop users belong to a tenant.
 */
import { createHash, createPublicKey } from "node:crypto"

import { z } from "zod"

import { buildSourceMatcher } from "../../../broker-verify.mts"
import { requireVdiManage, vdiCode, type VdiUser } from "./guard"
import { normalizeNetwork } from "./networks"
import { DEFAULT_TENANT_ID } from "@/lib/tenant"

/** DER prefix of an Ed25519 SubjectPublicKeyInfo; the 32 raw key bytes follow. */
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex")

/**
 * An Ed25519 public key as SPKI PEM, from an SPKI PEM or the 32 raw bytes in
 * base64url. Anything else, any other key type, is null.
 */
export function normalizePortalKey(input: string): string | null {
  const text = input.trim()
  try {
    if (text.startsWith("-----BEGIN")) {
      // createPublicKey also parses a private key PEM: only a PUBLIC KEY block passes.
      if (!/^-----BEGIN PUBLIC KEY-----[A-Za-z0-9+/=\s]+-----END PUBLIC KEY-----$/.test(text)) return null
      const key = createPublicKey(text)
      return key.asymmetricKeyType === "ed25519" ? key.export({ type: "spki", format: "pem" }).toString() : null
    }
    if (!/^[A-Za-z0-9_-]{43}$/.test(text)) return null
    const raw = Buffer.from(text, "base64url")
    if (raw.length !== 32) return null
    return createPublicKey({ key: Buffer.concat([ED25519_SPKI_PREFIX, raw]), format: "der", type: "spki" }).export({ type: "spki", format: "pem" }).toString()
  } catch {
    return null
  }
}

/**
 * Accepted exactly when the listener can match it: its matcher skips what it
 * cannot parse, so a CIDR is valid when the matcher built from it alone
 * recognises its own base address.
 */
export function isValidCidr(cidr: string): boolean {
  const c = cidr.trim()
  if (!c || c.length > 64) return false
  return buildSourceMatcher([c])(c.split("/")[0])
}

/** A whole address family (0.0.0.0/0, ::/0, IPv4 written as ::ffff:0:0/96): as good as no source at all. */
function isAnySource(cidr: string): boolean {
  const [, length] = cidr.split("/")
  return length !== undefined && (Number(length) === 0 || normalizeNetwork(cidr)?.endsWith("/0") === true)
}

/** At least one: the verifier refuses a portal without sources. */
const cidrs = z.array(z.string().trim().refine(isValidCidr, "invalid CIDR").refine(c => !isAnySource(c), "a /0 network lets any address in")).min(1).max(64)

/** Where the desktops see it come from, as networks; none: any address may reach them (rdpSources.ts). */
const rdpSources = z.array(z.string().trim().refine(isValidCidr, "invalid CIDR").refine(c => !isAnySource(c), "a /0 network lets any address in")).max(64).transform((list, ctx) => {
  const networks = list.map(c => normalizeNetwork(c.includes("/") ? c : `${c}/${c.includes(":") ? 128 : 32}`))
  if (!networks.every(n => n !== null)) {
    ctx.addIssue({ code: "custom", message: "invalid CIDR" })
    return z.NEVER
  }
  return [...new Set(networks)]
})

/** Realms a portal serves, of any tenant. */
const realmIds = z.array(z.string().min(1).max(64)).max(1000).transform(ids => [...new Set(ids)])

export const portalCreateSchema = z.object({
  name: z.string().trim().min(1).max(64),
  publicKey: z.string().min(1).max(4096),
  allowedCidrs: cidrs,
  rdpSources: rdpSources.default([]),
  realmIds: realmIds.default([]),
  enabled: z.boolean().default(true),
}).strict()

export const LOGIN_MESSAGE_MAX = 1000
export const SUPPORT_TEXT_MAX = 200
export const SUPPORT_URL_MAX = 2048

/** Empty or blank clears the field (stored as null). */
const optionalText = (max: number) => z.string().trim().max(max).nullable().transform(v => (v ? v : null))

/** https only: the portal turns it into a link, so no javascript: or http: URL may get through. */
const supportUrl = z.string().trim().max(SUPPORT_URL_MAX).nullable().transform((v, ctx) => {
  if (!v) return null
  try {
    const u = new URL(v)
    if (u.protocol === "https:" && u.hostname !== "" && u.username === "" && u.password === "") return u.href
  } catch {
    // falls through to the issue below
  }
  ctx.addIssue({ code: "custom", message: "support URL must be https without credentials" })
  return z.NEVER
})

export const portalPatchSchema = z.object({
  name: z.string().trim().min(1).max(64),
  allowedCidrs: cidrs,
  rdpSources,
  realmIds,
  enabled: z.boolean(),
  loginMessage: optionalText(LOGIN_MESSAGE_MAX),
  supportText: optionalText(SUPPORT_TEXT_MAX),
  supportUrl,
}).partial().strict()

export const realmCreateSchema = z.object({
  name: z.string().trim().min(1).max(64),
  kind: z.enum(["ldap", "oidc"]),
  tenantId: z.string().min(1).max(64).optional(),
  enabled: z.boolean().default(true),
  emailsVerified: z.boolean().default(false),
}).strict()

export const realmPatchSchema = z.object({
  name: z.string().trim().min(1).max(64),
  enabled: z.boolean(),
  emailsVerified: z.boolean(),
}).partial().strict()

export const vdiUserPatchSchema = z.object({ disabled: z.boolean() }).strict()

export const isProvider = (user: VdiUser) => user.tenantId === DEFAULT_TENANT_ID

/** Portals are the provider's: anyone else gets the bare 404 of a missing route. */
export const providerOnly = (user: VdiUser) => (isProvider(user) ? null : vdiCode("not_found", 404))

/** Gate of what the provider sets up for its tenants, who may know that it exists: a plain 403. Null when the caller is the provider. */
export async function requireProvider(): Promise<Response | null> {
  const access = await requireVdiManage()
  if (access.denied) return access.denied
  return isProvider(access.user as VdiUser) ? null : vdiCode("forbidden", 403)
}

/** Rows the caller may reach: its own tenant, every tenant for the provider. */
export const reach = (user: VdiUser) => (isProvider(user) ? {} : { tenantId: user.tenantId })

/** SHA-256 of the SPKI DER of a normalised public key, lowercase hex. */
export function keyFingerprint(spkiPem: string): string {
  return createHash("sha256").update(createPublicKey(spkiPem).export({ type: "spki", format: "der" })).digest("hex")
}

const byName = { select: { id: true, name: true } } as const

/** The realms of a portal, as portalView reads them. */
export const withRealms = { realms: { select: { realm: byName }, orderBy: { realm: { name: "asc" } } } } as const

/** The users and portals of a realm, as realmView reads them. */
export const withPortals = { _count: { select: { users: true } }, portals: { select: { portal: byName }, orderBy: { portal: { name: "asc" } } } } as const

type Named = { id: string; name: string }

export function portalView(p: { id: string; name: string; publicKey: string; allowedCidrs: string[]; rdpSources: string[]; enabled: boolean; lastSeenAt: Date | null; lastVersion: string | null; loginMessage: string | null; supportText: string | null; supportUrl: string | null; createdAt: Date; realms: { realm: Named }[] }) {
  const { id, name, publicKey, allowedCidrs, rdpSources, enabled, lastSeenAt, lastVersion, loginMessage, supportText, supportUrl, createdAt } = p
  return { id, name, publicKey, allowedCidrs, rdpSources, enabled, lastSeenAt, lastVersion, loginMessage, supportText, supportUrl, createdAt, realms: p.realms.map(l => l.realm) }
}

/** The portals are the provider's: a tenant learns how many serve its realm, never which. */
export function realmView(user: VdiUser, r: { id: string; tenantId: string; kind: string; name: string; enabled: boolean; emailsVerified: boolean; createdAt: Date; _count: { users: number }; portals: { portal: Named }[] }) {
  const { id, tenantId, kind, name, enabled, emailsVerified, createdAt } = r
  return {
    id, tenantId, kind, name, enabled, emailsVerified, userCount: r._count.users, createdAt,
    portalCount: r.portals.length,
    ...(isProvider(user) ? { portals: r.portals.map(l => l.portal) } : {}),
  }
}
