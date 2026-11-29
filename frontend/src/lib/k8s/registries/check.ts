import { adapterFor } from './adapters'
import { RegistryError } from './http'
import type { RegistryConn } from './types'

/** Reaches the registry with its credentials: ok, or the error code that stopped it. */
export async function checkRegistry(conn: RegistryConn): Promise<{ ok: boolean; error: string | null }> {
  try {
    await adapterFor(conn).check()
    return { ok: true, error: null }
  } catch (e) {
    if (e instanceof RegistryError) return { ok: false, error: e.code }
    throw e
  }
}
