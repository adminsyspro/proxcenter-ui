// GET /api/v1/admin/showback/settings   the price grid, with the vDCs and
//                                       storages it can price
// PUT /api/v1/admin/showback/settings   the price grid
//
// vDC showback (roadmap#286): provider tenant, licence showback, admin.settings.
import { NextResponse } from 'next/server'

import { withAudit } from '@/lib/audit/withAudit'
import { listVdcs } from '@/lib/vdc'
import { requireShowbackSettings } from '@/lib/vdc/showback/guard'
import { loadShowbackSettings, saveShowbackSettings, showbackSettingsSchema } from '@/lib/vdc/showback/settings'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET() {
  const denied = await requireShowbackSettings()
  if (denied) return denied
  const [settings, vdcs] = await Promise.all([loadShowbackSettings(), listVdcs()])
  // The usage history measures apart the storages a vDC puts disks on: its
  // primary storage and its storage policies' (roadmap#309). A price on any
  // other storage would never match a sample.
  const storages = [...new Set(vdcs.flatMap(v => [
    v.primaryStorage,
    ...(v.storagePolicies ?? []).map((sp: { storageId: string }) => sp.storageId),
  ]))]
    .filter((s): s is string => Boolean(s)).sort((a, b) => a.localeCompare(b))
  return NextResponse.json({
    data: {
      settings,
      vdcs: vdcs.map(v => ({ id: v.id, name: v.name, tenantName: v.tenantName ?? '' })),
      storages,
    },
  })
}

async function handlePut(req: Request) {
  const denied = await requireShowbackSettings()
  if (denied) return denied
  let raw: unknown
  try {
    raw = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }
  const parsed = showbackSettingsSchema.safeParse(raw)
  if (!parsed.success) return NextResponse.json({ error: 'Invalid showback settings', issues: parsed.error.issues }, { status: 400 })
  return NextResponse.json({ data: await saveShowbackSettings(parsed.data) })
}

export const PUT = withAudit({ category: 'settings', resourceType: 'vdc_showback_settings' }, handlePut)
