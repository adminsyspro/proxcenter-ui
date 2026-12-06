/**
 * Shared pieces of the portal, realm and VDI user admin routes (roadmap#285):
 * body schemas, key and CIDR validation, the shapes sent to the UI.
 *
 * A portal is infrastructure that serves several tenants: only the provider
 * tenant pairs one. Realms and desktop users belong to a tenant.
 */
import { createHash, createPublicKey } from "node:crypto"

import { z } from "zod"

import { buildSourceMatcher } from "../../../broker/verify.js"
import { vdiCode, type VdiUser } from "./guard"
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

/** An empty list means any source: the verifier only checks a non-empty list. */
const cidrs = z.array(z.string().trim().refine(isValidCidr, "invalid CIDR")).max(64)

export const portalCreateSchema = z.object({
  name: z.string().trim().min(1).max(64),
  publicKey: z.string().min(1).max(4096),
  allowedCidrs: cidrs,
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
}).strict()

export const realmPatchSchema = z.object({
  name: z.string().trim().min(1).max(64),
  enabled: z.boolean(),
}).partial().strict()

export const vdiUserPatchSchema = z.object({ disabled: z.boolean() }).strict()

export const isProvider = (user: VdiUser) => user.tenantId === DEFAULT_TENANT_ID

/** Portals are the provider's: anyone else gets the bare 404 of a missing route. */
export const providerOnly = (user: VdiUser) => (isProvider(user) ? null : vdiCode("not_found", 404))

/** Rows the caller may reach: its own tenant, every tenant for the provider. */
export const reach = (user: VdiUser) => (isProvider(user) ? {} : { tenantId: user.tenantId })

/** SHA-256 of the SPKI DER of a normalised public key, lowercase hex. */
export function keyFingerprint(spkiPem: string): string {
  return createHash("sha256").update(createPublicKey(spkiPem).export({ type: "spki", format: "der" })).digest("hex")
}

export function portalView(p: { id: string; name: string; publicKey: string; allowedCidrs: string[]; enabled: boolean; lastSeenAt: Date | null; lastVersion: string | null; loginMessage: string | null; supportText: string | null; supportUrl: string | null; createdAt: Date }) {
  const { id, name, publicKey, allowedCidrs, enabled, lastSeenAt, lastVersion, loginMessage, supportText, supportUrl, createdAt } = p
  return { id, name, publicKey, allowedCidrs, enabled, lastSeenAt, lastVersion, loginMessage, supportText, supportUrl, createdAt }
}

export function realmView(r: { id: string; tenantId: string; kind: string; name: string; enabled: boolean; createdAt: Date }, userCount: number) {
  const { id, tenantId, kind, name, enabled, createdAt } = r
  return { id, tenantId, kind, name, enabled, userCount, createdAt }
}
