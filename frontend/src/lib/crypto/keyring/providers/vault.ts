// Vault / OpenBao Transit (verified API): AppRole POST /v1/auth/approle/login
// {role_id, secret_id} -> {auth: {client_token}}; POST /v1/<mount>/encrypt/<key>
// {plaintext (base64)} -> {data: {ciphertext}}; POST /v1/<mount>/decrypt/<key>
// {ciphertext} -> {data: {plaintext (base64)}}; header X-Vault-Token.
import type { KekProvider } from '../kek'
import { credential, dispatcherFor, postJson, requiredSettings } from './remote'

type Env = Record<string, string | undefined>

export function vaultProvider(env: Env): KekProvider {
  const s = requiredSettings(env, ['PROXCENTER_KEK_VAULT_ADDR', 'PROXCENTER_KEK_VAULT_KEY', 'PROXCENTER_KEK_VAULT_ROLE_ID'])
  const secretId = credential(env, 'PROXCENTER_KEK_VAULT_SECRET_ID')
  const addr = s.PROXCENTER_KEK_VAULT_ADDR.replace(/\/+$/, '')
  const mount = (env.PROXCENTER_KEK_VAULT_MOUNT ?? '').trim().replace(/^\/+|\/+$/g, '') || 'transit'
  const key = s.PROXCENTER_KEK_VAULT_KEY
  const namespace = env.PROXCENTER_KEK_VAULT_NAMESPACE?.trim()
  const dispatcher = dispatcherFor(env.PROXCENTER_KEK_VAULT_CA_FILE?.trim() || undefined, env.PROXCENTER_KEK_VAULT_CA_PEM?.trim() || undefined)
  const headers = (token?: string) => ({ ...(token ? { 'X-Vault-Token': token } : {}), ...(namespace ? { 'X-Vault-Namespace': namespace } : {}) })

  // One AppRole login serves the calls until its token nears expiry
  // (roadmap#311): a login per call left thousands of live tokens a day.
  let cached: { token: string; until: number } | undefined

  async function token(): Promise<{ token: string; reused: boolean }> {
    if (cached && Date.now() < cached.until) return { token: cached.token, reused: true }
    const login = await postJson<{ auth?: { client_token?: string; lease_duration?: number } }>('vault login', dispatcher, `${addr}/v1/auth/approle/login`, headers(), { role_id: s.PROXCENTER_KEK_VAULT_ROLE_ID, secret_id: secretId() })
    if (!login.auth?.client_token) throw new Error('vault login: no token in the answer')
    cached = { token: login.auth.client_token, until: Date.now() + tokenReuseMs(login.auth.lease_duration) }
    return { token: cached.token, reused: false }
  }

  /** Runs call with a token; a reused one may have been revoked: one fresh login, once. */
  async function withToken<T>(call: (token: string) => Promise<T>): Promise<T> {
    const first = await token()
    try {
      return await call(first.token)
    } catch (err) {
      if (!first.reused) throw err
      cached = undefined
      return call((await token()).token)
    }
  }

  const path = (op: 'encrypt' | 'decrypt') => `${addr}/v1/${mount}/${op}/${encodeURIComponent(key)}`

  return {
    ref: `vault:${mount}/${key}`,
    async wrap(plain) {
      const out = await withToken(t => postJson<{ data?: { ciphertext?: string } }>('vault', dispatcher, path('encrypt'), headers(t), { plaintext: plain.toString('base64') }))
      if (!out.data?.ciphertext) throw new Error('vault: no ciphertext in the answer')
      return out.data.ciphertext
    },
    async unwrap(wrapped) {
      const out = await withToken(t => postJson<{ data?: { plaintext?: string } }>('vault', dispatcher, path('decrypt'), headers(t), { ciphertext: wrapped }))
      if (!out.data?.plaintext) throw new Error('vault: no plaintext in the answer')
      return Buffer.from(out.data.plaintext, 'base64')
    },
  }
}

/** How long a token is reused: most of its lease, at most an hour. */
export function tokenReuseMs(leaseSeconds: number | undefined): number {
  const lease = (leaseSeconds ?? 0) * 1000
  return lease <= 0 || lease > 3_600_000 ? 3_600_000 : Math.floor(lease * 0.8)
}
