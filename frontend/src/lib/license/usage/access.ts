import { NextResponse } from "next/server"

import { checkPermission, PERMISSIONS } from "@/lib/rbac"
import { requireProviderTenant } from "@/lib/tenant"

import { USAGE_KINDS, type UsageKind } from "./levels"

type Access = { denied: Response; kind?: undefined; scope?: undefined } | { denied: null; kind: UsageKind; scope: string }

/** Every tenant is in these figures: the same gates as the licences themselves. */
export async function requireLicenceUsage(req: Request, kind: string): Promise<Access> {
  const denied = (await requireProviderTenant()) ?? (await checkPermission(PERMISSIONS.ADMIN_SETTINGS))
  if (denied) return { denied }
  const known = USAGE_KINDS.find(k => k === kind)
  if (!known) return { denied: NextResponse.json({ error: "not_found" }, { status: 404 }) }
  return { denied: null, kind: known, scope: new URL(req.url).searchParams.get("scope") ?? "" }
}
