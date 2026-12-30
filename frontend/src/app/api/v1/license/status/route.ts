import { NextResponse } from "next/server"

import { orchestratorServiceHeaders } from "@/lib/orchestrator/headers"
import { isOfflineMode } from "@/lib/offline"
import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { requireProviderTenant } from "@/lib/tenant"
import { ORCHESTRATOR_URL } from "@/lib/orchestrator/url"
import { withoutQuantitiesForCaller } from "@/lib/k8s/license/audience"
import { LICENSE_STATUS_TIMEOUT_MS } from "@/lib/auth/requireEnterprise"
import { recallTerms } from "@/lib/license/heldTerms"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"


// Default community license status when orchestrator is unavailable
const DEFAULT_COMMUNITY_STATUS = {
  licensed: false,
  expired: false,
  edition: 'community',
  features: ['dashboard', 'inventory', 'backups', 'storage'],
  options: [],
}

// Whoever holds the pairing code can approve the pairing on the portal and
// own the instance, so the code, its link and the identity of the pairing
// only go to the people allowed to connect (the same gates as the connect
// route). Everyone else still reads the rest of the status.
const PAIRING_SECRETS = ["user_code", "verification_url", "pairing_expires_at", "customer_name", "instance_id"]

async function canSeePairingSecrets(): Promise<boolean> {
  try {
    if (await requireProviderTenant()) return false

    return !(await checkPermission(PERMISSIONS.ADMIN_SETTINGS))
  } catch {
    return false
  }
}

// What a tenant's interface reads of the licence: whether it is licensed, its
// edition, features and options, and when it ends. The licensee, the usage,
// the instance, the portal link and the licence ids are the provider's.
const TENANT_FIELDS = ["licensed", "edition", "features", "options", "option_terms", "expired", "expires_at", "days_remaining", "expiration_warn"]

async function forCallerTenant(data: any): Promise<any> {
  if (!data || typeof data !== "object") return data
  const provider = await requireProviderTenant().then(r => r === null).catch(() => false)
  if (provider) return data
  return Object.fromEntries(TENANT_FIELDS.filter(k => k in data).map(k => [k, data[k]]))
}

async function withVisibleConnection(data: any): Promise<any> {
  const connection = data?.connection
  if (!connection || typeof connection !== "object") return data
  if (await canSeePairingSecrets()) return data
  const visible = { ...connection }
  for (const key of PAIRING_SECRETS) delete visible[key]

  return { ...data, connection: visible }
}

/** What was last said of the VDI, for when the orchestrator cannot say: its pages stay, as its desktops do (lib/license/heldTerms). */
async function recalledTerms(): Promise<Record<string, unknown>> {
  const terms = await recallTerms()
  return terms ? withoutQuantitiesForCaller({ option_terms: terms }) : {}
}

export async function GET() {
  const offline = isOfflineMode()

  try {
    const res = await fetch(`${ORCHESTRATOR_URL}/api/v1/license/status`, {
      headers: orchestratorServiceHeaders(),
      cache: "no-store",
      signal: AbortSignal.timeout(LICENSE_STATUS_TIMEOUT_MS),
    })

    const data = await res.json()

    if (!res.ok) {
      return NextResponse.json(
        { error: data?.error || `HTTP ${res.status}`, offline, ...(await recalledTerms()) },
        { status: res.status }
      )
    }

    // The option quantities (K8S nodes) are installation-wide: the provider side only.
    return NextResponse.json({ ...(await forCallerTenant(await withoutQuantitiesForCaller(await withVisibleConnection(data)))), ...(data?.option_terms === null && await recalledTerms()), offline })
  } catch (e: any) {
    // Return default community license when orchestrator is unavailable (silent)
    if (e?.message?.includes('ECONNREFUSED') ||
        e?.message?.includes('fetch failed') ||
        e?.message?.includes('timeout')) {
      return NextResponse.json({ ...DEFAULT_COMMUNITY_STATUS, ...(await recalledTerms()), offline })
    }

    // Log only unexpected errors
    console.error("License status fetch failed:", e?.message)

    return NextResponse.json(
      { error: e?.message || "Failed to fetch license status", offline },
      { status: 500 }
    )
  }
}
