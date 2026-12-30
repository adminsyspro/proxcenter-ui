// A KEK held in this process: wrapping is AES-256-GCM under it.
import { openPayload, sealPayload } from '../aead'
import type { KekProvider } from '../kek'

export function localProvider(ref: string, kek: Buffer): KekProvider {
  return {
    ref,
    wrap: async plain => sealPayload(kek, plain),
    unwrap: async wrapped => openPayload(kek, wrapped),
  }
}
