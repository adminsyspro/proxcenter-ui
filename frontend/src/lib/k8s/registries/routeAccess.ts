import { NextResponse } from 'next/server'
import { requireK8sSharedPermission } from '../requireK8sPermission'
import { resolveStrictTenant } from '../strictTenant'
import { findRegistry } from './repository'
import { RegistryError } from './http'

/** A registry answer turned into a route answer: what went wrong, never the registry's own text. */
export function registryFailure(e: unknown): NextResponse {
  if (e instanceof RegistryError) {
    const status = e.code === 'invalid_url' ? 400 : 502
    return NextResponse.json({ error: e.code, ...(e.status ? { upstreamStatus: e.status } : {}) }, { status })
  }
  throw e
}

export type RegistryAccess =
  | { ok: true; tenantId: string; row: any; response?: undefined }
  | { ok: false; tenantId?: undefined; row?: undefined; response: Response }

/** Permission, strict tenant, then the tenant's registry (404 for another tenant's). */
export async function requireRegistry(id: string, permission: string): Promise<RegistryAccess> {
  const denied = await requireK8sSharedPermission(permission)
  if (denied) return { ok: false, response: denied }
  const tenant = await resolveStrictTenant()
  if (!tenant.ok) return { ok: false, response: tenant.response }
  const row = await findRegistry(tenant.tenantId, id)
  if (!row) return { ok: false, response: NextResponse.json({ error: 'Registry not found' }, { status: 404 }) }
  return { ok: true, tenantId: tenant.tenantId, row }
}
