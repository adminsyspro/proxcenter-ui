// Vault / OpenBao Transit (verified API): AppRole POST /v1/auth/approle/login
// {role_id, secret_id} -> {auth: {client_token}}; POST /v1/<mount>/encrypt/<key>
// {plaintext (base64)} -> {data: {ciphertext}}; POST /v1/<mount>/decrypt/<key>
// {ciphertext} -> {data: {plaintext (base64)}}; header X-Vault-Token.
import type { KekProvider } from '../kek'
import { dispatcherFor, postJson, readSecretFile, requiredSettings } from './remote'

type Env = Record<string, string | undefined>

export function vaultProvider(env: Env): KekProvider {
  const s = requiredSettings(env, ['PROXCENTER_KEK_VAULT_ADDR', 'PROXCENTER_KEK_VAULT_KEY', 'PROXCENTER_KEK_VAULT_ROLE_ID', 'PROXCENTER_KEK_VAULT_SECRET_ID_FILE'])
  const addr = s.PROXCENTER_KEK_VAULT_ADDR.replace(/\/+$/, '')
  const mount = (env.PROXCENTER_KEK_VAULT_MOUNT ?? '').trim().replace(/^\/+|\/+$/g, '') || 'transit'
  const key = s.PROXCENTER_KEK_VAULT_KEY
  const namespace = env.PROXCENTER_KEK_VAULT_NAMESPACE?.trim()
  const dispatcher = dispatcherFor(env.PROXCENTER_KEK_VAULT_CA_FILE?.trim() || undefined)
  const headers = (token?: string) => ({ ...(token ? { 'X-Vault-Token': token } : {}), ...(namespace ? { 'X-Vault-Namespace': namespace } : {}) })

  async function token(): Promise<string> {
    const secretId = readSecretFile('PROXCENTER_KEK_VAULT_SECRET_ID_FILE', s.PROXCENTER_KEK_VAULT_SECRET_ID_FILE)
    const login = await postJson<{ auth?: { client_token?: string } }>('vault login', dispatcher, `${addr}/v1/auth/approle/login`, headers(), { role_id: s.PROXCENTER_KEK_VAULT_ROLE_ID, secret_id: secretId })
    if (!login.auth?.client_token) throw new Error('vault login: no token in the answer')
    return login.auth.client_token
  }

  const path = (op: 'encrypt' | 'decrypt') => `${addr}/v1/${mount}/${op}/${encodeURIComponent(key)}`

  return {
    ref: `vault:${mount}/${key}`,
    async wrap(plain) {
      const out = await postJson<{ data?: { ciphertext?: string } }>('vault', dispatcher, path('encrypt'), headers(await token()), { plaintext: plain.toString('base64') })
      if (!out.data?.ciphertext) throw new Error('vault: no ciphertext in the answer')
      return out.data.ciphertext
    },
    async unwrap(wrapped) {
      const out = await postJson<{ data?: { plaintext?: string } }>('vault', dispatcher, path('decrypt'), headers(await token()), { ciphertext: wrapped })
      if (!out.data?.plaintext) throw new Error('vault: no plaintext in the answer')
      return Buffer.from(out.data.plaintext, 'base64')
    },
  }
}
