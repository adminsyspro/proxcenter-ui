/**
 * What the orchestrator last said of the VDI option, kept for when it does not
 * answer: the desktops need it for nothing, so their users do not stop with
 * it. The end of the key holds all the same.
 */
import type { UsageTerm } from "./usage/levels"

const KEY = "license.vdi_term"
const TENANT = "default"
const VDI = "vdi"

/** What this process last wrote or found; undefined before. */
let written: string | undefined

// Lazy: every gate of the application reads the licence, few of them the database.
const database = async () => (await import("@/lib/db/prisma")).prisma

/** Written when it changes only. Never fails the reading of the licence. */
export async function rememberTerms(terms: Record<string, UsageTerm>): Promise<void> {
  const term = terms[VDI] ? { quantity: terms[VDI].quantity, until: terms[VDI].until } : null
  const text = JSON.stringify(term)
  if (text === written) return
  try {
    const db = await database()
    const where = { key_tenantId: { key: KEY, tenantId: TENANT } }
    if (term) await db.setting.upsert({ where, create: { key: KEY, tenantId: TENANT, value: term }, update: { value: term, updatedAt: new Date() } })
    else await db.setting.deleteMany({ where: { key: KEY, tenantId: TENANT } })
    written = text
  } catch (e) {
    console.warn("[license] the VDI option could not be kept:", e instanceof Error ? e.message : "unknown error")
  }
}

/** Null when it never said, or said that there is none. */
export async function recallTerms(): Promise<Record<string, UsageTerm> | null> {
  try {
    const row = await (await database()).setting.findUnique({ where: { key_tenantId: { key: KEY, tenantId: TENANT } }, select: { value: true } })
    const term = row?.value as { quantity?: unknown; until?: unknown } | null | undefined
    if (!term || typeof term.quantity !== "number") return null
    return { [VDI]: { quantity: term.quantity, until: typeof term.until === "string" ? term.until : null } }
  } catch {
    return null
  }
}

/** For the tests. @internal */
export const forgetWritten = () => { written = undefined }
