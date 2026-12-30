// Who may read the K8S add-on figures. They are installation-wide (every
// tenant's nodes together), so they reach only the provider side, the same
// audience as the License settings: the provider tenant with the right that
// manages licences. A tenant learns at most that the licence is full, and a
// quota refusal reaches it without the figures.

import { NextResponse } from 'next/server'

import { checkPermission, PERMISSIONS } from '@/lib/rbac'
import { requireProviderTenant } from '@/lib/tenant'

import { K8S_NODE_QUOTA_ERROR, quotaLevel, type K8sNodeUsageFigures } from './nodeQuota'

async function canSeeQuotaFigures(): Promise<boolean> {
  try {
    if (await requireProviderTenant()) return false
    return !(await checkPermission(PERMISSIONS.ADMIN_SETTINGS))
  } catch {
    return false
  }
}

/** Indirection so route tests can set the caller's side. @internal */
export const _audience = { canSeeQuotaFigures }

export { canSeeQuotaFigures }

/** A K8S_NODE_QUOTA refusal as the caller may read it: the figures for the provider side, none for a tenant. */
export async function quotaResponseForCaller(res: Response): Promise<Response> {
  if (res.status !== 403) return res
  const body = await res.clone().json().catch(() => null) as { error?: unknown } | null
  if (body?.error !== K8S_NODE_QUOTA_ERROR) return res
  if (await _audience.canSeeQuotaFigures()) return res
  return NextResponse.json({ error: K8S_NODE_QUOTA_ERROR }, { status: 403 })
}

/** A license answer (status, features) without the option quantities, unless the caller may read them; of the terms, only which options are held stays. */
export async function withoutQuantitiesForCaller<T extends Record<string, unknown>>(data: T): Promise<T> {
  if (!data || typeof data !== 'object' || !('option_quantities' in data || 'option_terms' in data)) return data
  if (await _audience.canSeeQuotaFigures()) return data
  const { option_quantities: _q, option_terms: terms, ...rest } = data
  const held = terms && typeof terms === 'object' ? { option_terms: Object.fromEntries(Object.keys(terms).map(id => [id, {}])) } : {}
  return { ...rest, ...held } as unknown as T
}

/** The usage as the caller may read it: the figures, or for a tenant only whether the licence is full. */
export async function usageForCaller(figures: K8sNodeUsageFigures): Promise<K8sNodeUsageFigures | { full: boolean }> {
  if (await _audience.canSeeQuotaFigures()) return figures
  return { full: quotaLevel(figures.licensed, figures.used) === 'full' }
}
