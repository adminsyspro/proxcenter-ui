// Scaleway Key Manager v1alpha1 (verified in the official Go SDK): POST
// <api>/key-manager/v1alpha1/regions/<region>/keys/<keyId>/encrypt
// {plaintext, associated_data} (base64) -> {ciphertext (base64)}; .../decrypt
// {ciphertext, associated_data} -> {plaintext (base64)}; header X-Auth-Token.
import type { KekProvider } from '../kek'
import { dispatcherFor, KMS_CONTEXT, postJson, readSecretFile, requiredSettings } from './remote'

type Env = Record<string, string | undefined>

export function scalewayProvider(env: Env): KekProvider {
  const s = requiredSettings(env, ['PROXCENTER_KEK_SCALEWAY_KEY_ID', 'PROXCENTER_KEK_SCALEWAY_REGION', 'PROXCENTER_KEK_SCALEWAY_SECRET_KEY_FILE'])
  const api = (env.PROXCENTER_KEK_SCALEWAY_API?.trim() || 'https://api.scaleway.com').replace(/\/+$/, '')
  const base = `${api}/key-manager/v1alpha1/regions/${encodeURIComponent(s.PROXCENTER_KEK_SCALEWAY_REGION)}/keys/${encodeURIComponent(s.PROXCENTER_KEK_SCALEWAY_KEY_ID)}`
  const dispatcher = dispatcherFor()
  const headers = () => ({ 'X-Auth-Token': readSecretFile('PROXCENTER_KEK_SCALEWAY_SECRET_KEY_FILE', s.PROXCENTER_KEK_SCALEWAY_SECRET_KEY_FILE) })
  const associated = Buffer.from(KMS_CONTEXT, 'utf8').toString('base64')

  return {
    ref: `scaleway:${s.PROXCENTER_KEK_SCALEWAY_REGION}/${s.PROXCENTER_KEK_SCALEWAY_KEY_ID}`,
    async wrap(plain) {
      const out = await postJson<{ ciphertext?: string }>('scaleway', dispatcher, `${base}/encrypt`, headers(), { plaintext: plain.toString('base64'), associated_data: associated })
      if (!out.ciphertext) throw new Error('scaleway: no ciphertext in the answer')
      return out.ciphertext
    },
    async unwrap(wrapped) {
      const out = await postJson<{ plaintext?: string }>('scaleway', dispatcher, `${base}/decrypt`, headers(), { ciphertext: wrapped, associated_data: associated })
      if (!out.plaintext) throw new Error('scaleway: no plaintext in the answer')
      return Buffer.from(out.plaintext, 'base64')
    },
  }
}
