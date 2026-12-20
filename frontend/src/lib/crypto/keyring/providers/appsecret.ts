// KEK derived from APP_SECRET: the default, and what an existing install
// starts with. HKDF with its own info string, so the KEK is never
// sha256(APP_SECRET), the key of the legacy values.
import { hkdfSync } from 'node:crypto'

import type { KekProvider } from '../kek'
import { localProvider } from './local'

export const APPSECRET_KEK_INFO = 'proxcenter/kek/appsecret/v1'
export const APPSECRET_KEK_REF = 'appsecret:v1'

export function appSecretProvider(appSecret: string): KekProvider {
  const kek = Buffer.from(hkdfSync('sha256', appSecret, Buffer.alloc(0), APPSECRET_KEK_INFO, 32))
  return localProvider(APPSECRET_KEK_REF, kek)
}
