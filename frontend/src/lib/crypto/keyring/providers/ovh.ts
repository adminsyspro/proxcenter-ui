// OVHcloud KMS (verified API): POST <endpoint>/api/<okmsId>/v1/servicekey/<keyId>/encrypt
// {plaintext, context} -> {ciphertext}; .../decrypt {ciphertext, context} ->
// {plaintext}; header Authorization: Bearer <personal access token>. The data
// key travels base64-encoded in the plaintext field (the API takes a string).
import type { KekProvider } from '../kek'
import { dispatcherFor, KMS_CONTEXT, postJson, readSecretFile, requiredSettings } from './remote'

type Env = Record<string, string | undefined>

export function ovhProvider(env: Env): KekProvider {
  const s = requiredSettings(env, ['PROXCENTER_KEK_OVH_ENDPOINT', 'PROXCENTER_KEK_OVH_OKMS_ID', 'PROXCENTER_KEK_OVH_KEY_ID', 'PROXCENTER_KEK_OVH_TOKEN_FILE'])
  const base = `${s.PROXCENTER_KEK_OVH_ENDPOINT.replace(/\/+$/, '')}/api/${encodeURIComponent(s.PROXCENTER_KEK_OVH_OKMS_ID)}/v1/servicekey/${encodeURIComponent(s.PROXCENTER_KEK_OVH_KEY_ID)}`
  const dispatcher = dispatcherFor()
  const headers = () => ({ Authorization: `Bearer ${readSecretFile('PROXCENTER_KEK_OVH_TOKEN_FILE', s.PROXCENTER_KEK_OVH_TOKEN_FILE)}` })

  return {
    ref: `ovh:${s.PROXCENTER_KEK_OVH_OKMS_ID}/${s.PROXCENTER_KEK_OVH_KEY_ID}`,
    async wrap(plain) {
      const out = await postJson<{ ciphertext?: string }>('ovh kms', dispatcher, `${base}/encrypt`, headers(), { plaintext: plain.toString('base64'), context: KMS_CONTEXT })
      if (!out.ciphertext) throw new Error('ovh kms: no ciphertext in the answer')
      return out.ciphertext
    },
    async unwrap(wrapped) {
      const out = await postJson<{ plaintext?: string }>('ovh kms', dispatcher, `${base}/decrypt`, headers(), { ciphertext: wrapped, context: KMS_CONTEXT })
      if (!out.plaintext) throw new Error('ovh kms: no plaintext in the answer')
      return Buffer.from(out.plaintext, 'base64')
    },
  }
}
