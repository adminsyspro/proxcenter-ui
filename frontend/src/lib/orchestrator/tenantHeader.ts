// src/lib/orchestrator/tenantHeader.ts
//
// The tenant an orchestrator call is made for. The Go backend scopes what it
// lists by it, and checks again that the connections a customer names are its
// own. Left out for the provider tenant ('default'), which works on the whole
// fleet, and outside a request (background jobs).

export async function tenantHeader(): Promise<Record<string, string>> {
  try {
    // Imported on use: the callers of ./client and ./headers must not load the
    // tenant and auth chain upfront.
    const { getCurrentTenantId, DEFAULT_TENANT_ID } = await import('@/lib/tenant')
    const tenantId = await getCurrentTenantId()
    return tenantId && tenantId !== DEFAULT_TENANT_ID ? { 'X-Tenant-ID': tenantId } : {}
  } catch (e) {
    // A session refused its tenant must not reach the orchestrator in
    // provider mode (roadmap#79).
    if ((e as Error)?.name === 'TenantAccessError') throw e
    return {}
  }
}
