export const dynamic = "force-dynamic"
import { NextRequest, NextResponse } from 'next/server'

import { orchestratorFetch } from '@/lib/orchestrator'
import { refuseAmbiguousBody } from '@/lib/orchestrator/requestBody'
import { checkPermission, PERMISSIONS } from '@/lib/rbac'
import { requireProviderTenant } from '@/lib/tenant'
import { withAudit } from '@/lib/audit/withAudit'
import { secretRetypeBody } from '@/lib/crypto/savedSecret'

type SmtpSettings = { smtp_host?: string; smtp_port?: number; smtp_user?: string; smtp_password?: string; skip_verify?: boolean }

/**
 * Whether a save leaves the SMTP password blank while it would go to another
 * server than the one it was saved for. The orchestrator never says whether it
 * holds a password: an account name set for the first time counts as a change.
 */
async function smtpPasswordDue(email: SmtpSettings | null | undefined): Promise<boolean> {
  if (!email || email.smtp_password) return false
  const saved: SmtpSettings = (await orchestratorFetch<{ email?: SmtpSettings }>('/notifications/settings'))?.email ?? {}
  const next: SmtpSettings = { ...saved, ...email }
  if (!next.smtp_user) return false

  const server = (s: SmtpSettings) => `${(s.smtp_host ?? '').trim().toLowerCase()}:${s.smtp_port ?? ''}`

  return !saved.smtp_user || server(saved) !== server(next) || (!!next.skip_verify && !saved.skip_verify)
}

export async function GET() {
  // Notification settings are global (orchestrator not tenant-aware) — restrict to admins
  const denied = await checkPermission(PERMISSIONS.ADMIN_SETTINGS)
  if (denied) return denied
  // Notifications are global and the tab is provider-only: a tenant admin
  // holds admin.settings too, and must not read the recipients or add a
  // channel that receives every tenant's alerts.
  const providerGate = await requireProviderTenant()
  if (providerGate) return providerGate

  try {
    const data = await orchestratorFetch('/notifications/settings')


return NextResponse.json(data)
  } catch (error: any) {
    if ((error as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
      console.error('Failed to get notification settings:', error)
    }

return NextResponse.json(
      { error: error.message || 'Failed to get notification settings' },
      { status: 500 }
    )
  }
}

async function handlePut(request: NextRequest) {
  // Notification settings are global (orchestrator not tenant-aware) — restrict to admins
  const denied = await checkPermission(PERMISSIONS.ADMIN_SETTINGS)
  if (denied) return denied
  const providerGate = await requireProviderTenant()
  if (providerGate) return providerGate

  try {
    const body = await request.json()
    const ambiguous = refuseAmbiguousBody(body)
    if (ambiguous) return ambiguous

    if (await smtpPasswordDue(body?.email)) return NextResponse.json(secretRetypeBody(), { status: 400 })

    const data = await orchestratorFetch('/notifications/settings', {
      method: 'PUT',
      body
    })


return NextResponse.json(data)
  } catch (error: any) {
    if ((error as any)?.code !== 'ORCHESTRATOR_UNAVAILABLE') {
      console.error('Failed to update notification settings:', error)
    }

return NextResponse.json(
      { error: error.message || 'Failed to update notification settings' },
      { status: 500 }
    )
  }
}

export const PUT = withAudit({ category: 'alerts', resourceType: 'setting' }, handlePut)
