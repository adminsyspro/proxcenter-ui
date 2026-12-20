// Key-encrypting key (KEK) providers (roadmap#311). The KEK wraps the data
// keys and the pepper stored in encryption_keys; it never reaches the
// database. Settings come from the environment (PROXCENTER_KEK_*).
import { appSecretProvider } from './providers/appsecret'
import { fileProvider } from './providers/file'

export interface KekProvider {
  /** Names the KEK in encryption_keys.kek_ref, never the key itself. */
  ref: string
  wrap(plain: Buffer): Promise<string>
  unwrap(wrapped: string): Promise<Buffer>
}

type Env = Record<string, string | undefined>

export function resolveKekProvider(env: Env = process.env): KekProvider {
  const kind = (env.PROXCENTER_KEK_PROVIDER || 'appsecret').trim()
  switch (kind) {
    case 'appsecret': {
      const secret = env.APP_SECRET
      if (!secret) throw new Error('APP_SECRET is missing in .env')
      return appSecretProvider(secret)
    }
    case 'file': {
      const p = env.PROXCENTER_KEK_FILE
      if (!p) throw new Error('PROXCENTER_KEK_FILE is required by the file KEK provider')
      return fileProvider(p)
    }
    default:
      throw new Error(`unknown KEK provider ${kind}`)
  }
}
