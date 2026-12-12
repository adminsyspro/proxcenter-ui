import { adapterFor } from './adapters'
import { tenantInfraGuard } from '../server/tenantGuard'
import { RegistryError } from './http'
import type { RegistryConn } from './types'

/** Reaches the registry with its credentials: ok, or the error code that stopped it. */
export async function checkRegistry(conn: RegistryConn): Promise<{ ok: boolean; error: string | null }> {
  try {
    // Made on the caller's behalf: a tenant's never reaches the provider's infrastructure.
    await adapterFor(conn, undefined, await tenantInfraGuard()).check()
    return { ok: true, error: null }
  } catch (e) {
    if (e instanceof RegistryError) return { ok: false, error: e.code }
    throw e
  }
}
