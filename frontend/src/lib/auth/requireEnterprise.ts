import { NextResponse } from "next/server"

import { effectiveHasFeature } from "@/lib/license/features"
import { recallTerms, rememberTerms } from "@/lib/license/heldTerms"
import type { UsageTerm } from "@/lib/license/usage/levels"
import type { PerLicenseUsage } from "@/lib/license/view"
import { orchestratorServiceHeaders } from "@/lib/orchestrator/headers"
import { ORCHESTRATOR_URL } from "@/lib/orchestrator/url"

// Every feature gate waits on this call, so an orchestrator that accepts the
// connection but never answers must not hold the request until undici's 300s
// default: past this budget the verdict is the fail-closed fallback.
export const LICENSE_STATUS_TIMEOUT_MS = 10_000

const COMMUNITY_FALLBACK = {
  enterprise: false,
  edition: "community",
  licensed: false,
  expired: false,
  features: [] as string[],
  options: [] as string[],
  optionQuantities: {} as Record<string, number>,
  resolved: false,
}

export type ServerLicense = {
  enterprise: boolean
  edition: string
  licensed: boolean
  expired: boolean
  features: string[]
  options: string[]
  /** Capability -> licensed quantity of the option keys (K8S: nodes); {} when none, never unlimited. */
  optionQuantities?: Record<string, number>

  /**
   * The option keys held, ended ones included: the quantity each carries, and
   * its end. When the orchestrator does not say, what it last said of the VDI,
   * whose users go on then; absent when it never did.
   */
  optionTerms?: Record<string, UsageTerm>
  /** The Proxmox nodes each licence counts. */
  nodeLicenses?: PerLicenseUsage[]

  /**
   * True only when the orchestrator answered with a parseable payload. Absent or
   * false means this verdict is the fail-closed fallback: safe to DENY on, never
   * safe to GRANT a privilege on (issue #633 follow-up).
   */
  resolved?: boolean
}

/** The positive integer quantities of an option_quantities object; anything else is dropped. */
function readQuantities(raw: Record<string, unknown> | undefined): Record<string, number> {
  const out: Record<string, number> = {}
  if (!raw || typeof raw !== "object") return out
  for (const [id, n] of Object.entries(raw)) {
    if (typeof n === "number" && Number.isFinite(n) && n > 0) out[id] = Math.floor(n)
  }
  return out
}

/** The option_terms of the orchestrator; null when it could not read the keys, undefined from one that does not know them. */
function readTerms(raw: unknown): Record<string, UsageTerm> | null | undefined {
  if (raw === null || raw === undefined) return raw
  if (typeof raw !== "object") return undefined
  const out: Record<string, UsageTerm> = {}
  for (const [id, term] of Object.entries(raw as Record<string, { quantity?: unknown; until?: unknown } | null>)) {
    const n = term?.quantity
    out[id] = {
      quantity: typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0,
      until: typeof term?.until === "string" && !Number.isNaN(Date.parse(term.until)) ? term.until : null,
    }
  }
  return out
}

const withRecalledTerms = async (license: ServerLicense): Promise<ServerLicense> => {
  const optionTerms = await recallTerms()
  return optionTerms ? { ...license, optionTerms } : license
}

/**
 * Fetch license status from the orchestrator.
 * Fail-closed: any error, non-2xx response, or unreachable orchestrator
 * returns the community fallback (enterprise: false).
 * This matches the silent-community-default in the license/status proxy route.
 */
export async function getServerLicense(): Promise<ServerLicense> {
  try {
    const res = await fetch(`${ORCHESTRATOR_URL}/api/v1/license/status`, {
      headers: orchestratorServiceHeaders(),
      cache: "no-store",
      signal: AbortSignal.timeout(LICENSE_STATUS_TIMEOUT_MS),
    })

    if (!res.ok) return withRecalledTerms({ ...COMMUNITY_FALLBACK, optionQuantities: {} })

    const data: {
      licensed?: boolean
      expired?: boolean
      edition?: string
      features?: string[]
      options?: string[]
      option_quantities?: Record<string, unknown>
      option_terms?: unknown
      node_status?: { per_license?: unknown }
    } = await res.json()

    const expired = data.expired === true
    const optionTerms = readTerms(data.option_terms)
    if (optionTerms) await rememberTerms(optionTerms)
    const license: ServerLicense = {
      enterprise:
        data.licensed === true &&
        !expired &&
        (data.edition === "enterprise" || data.edition === "enterprise_plus"),
      edition: data.edition ?? "community",
      licensed: data.licensed ?? false,
      expired,
      features: data.features ?? [],
      options: data.options ?? [],
      optionQuantities: readQuantities(data.option_quantities),
      ...(optionTerms && { optionTerms }),
      ...(Array.isArray(data.node_status?.per_license) && { nodeLicenses: data.node_status.per_license }),
      resolved: true,
    }
    return optionTerms === null ? withRecalledTerms(license) : license
  } catch {
    return withRecalledTerms({ ...COMMUNITY_FALLBACK, optionQuantities: {} })
  }
}

/**
 * Indirection object so vi.spyOn can intercept getServerLicense in tests.
 * requireEnterprise calls through this object instead of a direct closure ref.
 * @internal
 */
export const _impl = { getServerLicense }

/**
 * Server-side Enterprise license guard for API routes.
 * Returns a 403 NextResponse when the current installation is not Enterprise,
 * or null when access is permitted.
 *
 * Usage in a route handler:
 *   const guard = await requireEnterprise()
 *   if (guard) return guard
 */
export async function requireEnterprise(): Promise<NextResponse | null> {
  const lic = await _impl.getServerLicense()
  if (!lic.enterprise) {
    return NextResponse.json({ error: "Enterprise feature" }, { status: 403 })
  }
  return null
}

/**
 * Server-side capability guard: grants when the feature is included in the
 * edition OR granted by an option (add-on) license. Fail-closed like
 * requireEnterprise. Returns a 403 NextResponse or null when permitted.
 */
export async function requireFeature(featureId: string): Promise<NextResponse | null> {
  const lic = await _impl.getServerLicense()
  if (!effectiveHasFeature(lic, featureId)) {
    return NextResponse.json({ error: "Feature not licensed", feature: featureId }, { status: 403 })
  }
  return null
}

/** Boolean variant for non-HTTP callers (inventory poller, GET defaults). */
export async function hasServerFeature(featureId: string): Promise<boolean> {
  return effectiveHasFeature(await _impl.getServerLicense(), featureId)
}
