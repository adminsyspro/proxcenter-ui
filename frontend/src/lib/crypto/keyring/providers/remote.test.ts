// Remote key-encrypting key providers (roadmap#311) against fake servers that
// follow the documented APIs. Their "ciphertext" is the base64 plaintext
// reversed, so a test sees exactly what reached them.
import { mkdtempSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { createServer as createTlsServer } from 'node:https'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { generateSelfSigned } from '@/lib/tls/selfSigned'

import { resolveKekProvider } from '../kek'
import { KMS_CONTEXT } from './remote'

const DEK = Buffer.from('0123456789abcdef0123456789abcdef')
const rev = (s: string) => [...s].reverse().join('')

function secretFile(value: string): string {
  const p = path.join(mkdtempSync(path.join(tmpdir(), 'kms-')), 'secret')
  writeFileSync(p, `${value}\n`, { mode: 0o600 })
  return p
}

type Handler = (req: IncomingMessage, body: any, res: ServerResponse) => void
const servers: Server[] = []
const seen: { path: string; headers: IncomingMessage['headers']; body: any }[] = []

async function serve(handler: Handler): Promise<string> {
  const srv = createServer((req, res) => {
    let raw = ''
    req.on('data', c => (raw += c))
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {}
      seen.push({ path: req.url ?? '', headers: req.headers, body })
      res.setHeader('Content-Type', 'application/json')
      handler(req, body, res)
    })
  })
  servers.push(srv)
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(srv.address() as { port: number }).port}`
}

afterEach(async () => {
  seen.length = 0
  await Promise.all(servers.splice(0).map(s => new Promise(r => s.close(r))))
})

const json = (res: ServerResponse, status: number, body: unknown) => { res.statusCode = status; res.end(JSON.stringify(body)) }

describe('Vault / OpenBao Transit', () => {
  async function vault() {
    const url = await serve((req, body, res) => {
      if (req.url === '/v1/auth/approle/login') {
        return body.role_id === 'role-1' && body.secret_id === 'secret-1' ? json(res, 200, { auth: { client_token: 'tok-1' } }) : json(res, 400, { errors: ['invalid'] })
      }
      if (req.headers['x-vault-token'] !== 'tok-1') return json(res, 403, { errors: ['denied'] })
      if (req.url === '/v1/transit/encrypt/pxc-kek') return json(res, 200, { data: { ciphertext: `vault:v1:${rev(body.plaintext)}` } })
      if (req.url === '/v1/transit/decrypt/pxc-kek') return json(res, 200, { data: { plaintext: rev(body.ciphertext.slice(9)) } })
      json(res, 404, {})
    })
    return { VAULT: url, env: { PROXCENTER_KEK_PROVIDER: 'vault', PROXCENTER_KEK_VAULT_ADDR: url, PROXCENTER_KEK_VAULT_KEY: 'pxc-kek', PROXCENTER_KEK_VAULT_ROLE_ID: 'role-1', PROXCENTER_KEK_VAULT_SECRET_ID_FILE: secretFile('secret-1') } }
  }

  it('wraps a data key in Vault and unwraps it, logging in with AppRole', async () => {
    const { env } = await vault()
    const p = resolveKekProvider(env)
    expect(p.ref).toBe('vault:transit/pxc-kek')
    const wrapped = await p.wrap(DEK)
    expect(wrapped.startsWith('vault:v1:')).toBe(true)
    expect(seen.find(s => s.path.includes('/encrypt/'))!.body).toEqual({ plaintext: DEK.toString('base64') })
    expect(await p.unwrap(wrapped)).toEqual(DEK)
  })

  // roadmap#311 review I3: one AppRole login serves the calls until its
  // token nears expiry, instead of a new token per call.
  it('logs in once for several calls', async () => {
    const { env } = await vault()
    const p = resolveKekProvider(env)
    const wrapped = await p.wrap(DEK)
    await p.unwrap(wrapped)
    await p.unwrap(wrapped)
    expect(seen.filter(s => s.path === '/v1/auth/approle/login')).toHaveLength(1)
  })

  it('names the provider and the status on a refusal, never the secret', async () => {
    const { env } = await vault()
    const p = resolveKekProvider({ ...env, PROXCENTER_KEK_VAULT_SECRET_ID_FILE: secretFile('wrong-secret') })
    await expect(p.unwrap('vault:v1:x')).rejects.toThrow(/^vault login: HTTP 400$/)
  })

  it('sends the namespace when one is set', async () => {
    const { env } = await vault()
    await resolveKekProvider({ ...env, PROXCENTER_KEK_PROVIDER: 'openbao', PROXCENTER_KEK_VAULT_NAMESPACE: 'team-a' }).wrap(DEK)
    expect(seen.every(s => s.headers['x-vault-namespace'] === 'team-a')).toBe(true)
  })
})

describe('OVHcloud KMS', () => {
  it('wraps and unwraps through the service key, with the PAT and the context', async () => {
    const url = await serve((req, body, res) => {
      if (req.headers.authorization !== 'Bearer pat-1' || body.context !== KMS_CONTEXT) return json(res, 403, {})
      if (req.url === '/api/okms-1/v1/servicekey/key-1/encrypt') return json(res, 200, { ciphertext: rev(body.plaintext) })
      if (req.url === '/api/okms-1/v1/servicekey/key-1/decrypt') return json(res, 200, { plaintext: rev(body.ciphertext) })
      json(res, 404, {})
    })
    const p = resolveKekProvider({ PROXCENTER_KEK_PROVIDER: 'ovh', PROXCENTER_KEK_OVH_ENDPOINT: url, PROXCENTER_KEK_OVH_OKMS_ID: 'okms-1', PROXCENTER_KEK_OVH_KEY_ID: 'key-1', PROXCENTER_KEK_OVH_TOKEN_FILE: secretFile('pat-1') })
    expect(p.ref).toBe('ovh:okms-1/key-1')
    expect(await p.unwrap(await p.wrap(DEK))).toEqual(DEK)
  })

  it('retries a server error, then gives up naming the last status', async () => {
    let calls = 0
    const url = await serve((_req, body, res) => (++calls < 3 ? json(res, 503, {}) : json(res, 200, { ciphertext: rev(body.plaintext) })))
    const env = { PROXCENTER_KEK_PROVIDER: 'ovh', PROXCENTER_KEK_OVH_ENDPOINT: url, PROXCENTER_KEK_OVH_OKMS_ID: 'o', PROXCENTER_KEK_OVH_KEY_ID: 'k', PROXCENTER_KEK_OVH_TOKEN_FILE: secretFile('pat') }
    await resolveKekProvider(env).wrap(DEK)
    expect(calls).toBe(3)
    calls = -100
    await expect(resolveKekProvider(env).wrap(DEK)).rejects.toThrow('ovh kms: HTTP 503')
  })
})

describe('credentials in a variable', () => {
  it('takes PROXCENTER_KEK_OVH_TOKEN when no file is given', async () => {
    const url = await serve((req, body, res) => (req.headers.authorization === 'Bearer pat-plain' ? json(res, 200, { ciphertext: rev(body.plaintext) }) : json(res, 403, {})))
    const p = resolveKekProvider({ PROXCENTER_KEK_PROVIDER: 'ovh', PROXCENTER_KEK_OVH_ENDPOINT: url, PROXCENTER_KEK_OVH_OKMS_ID: 'o', PROXCENTER_KEK_OVH_KEY_ID: 'k', PROXCENTER_KEK_OVH_TOKEN: 'pat-plain' })
    await expect(p.wrap(DEK)).resolves.toBeTruthy()
  })

  it('needs the variable or its file', () => {
    expect(() => resolveKekProvider({ PROXCENTER_KEK_PROVIDER: 'scaleway', PROXCENTER_KEK_SCALEWAY_REGION: 'fr-par', PROXCENTER_KEK_SCALEWAY_KEY_ID: 'k' }))
      .toThrow('PROXCENTER_KEK_SCALEWAY_SECRET_KEY or PROXCENTER_KEK_SCALEWAY_SECRET_KEY_FILE is required')
  })
})

describe('Scaleway Key Manager', () => {
  it('wraps and unwraps with the secret key and the associated data', async () => {
    const assoc = Buffer.from(KMS_CONTEXT).toString('base64')
    const url = await serve((req, body, res) => {
      if (req.headers['x-auth-token'] !== 'scw-secret' || body.associated_data !== assoc) return json(res, 403, {})
      if (req.url === '/key-manager/v1alpha1/regions/fr-par/keys/key-1/encrypt') return json(res, 200, { key_id: 'key-1', ciphertext: rev(body.plaintext) })
      if (req.url === '/key-manager/v1alpha1/regions/fr-par/keys/key-1/decrypt') return json(res, 200, { key_id: 'key-1', plaintext: rev(body.ciphertext) })
      json(res, 404, {})
    })
    const p = resolveKekProvider({ PROXCENTER_KEK_PROVIDER: 'scaleway', PROXCENTER_KEK_SCALEWAY_API: url, PROXCENTER_KEK_SCALEWAY_REGION: 'fr-par', PROXCENTER_KEK_SCALEWAY_KEY_ID: 'key-1', PROXCENTER_KEK_SCALEWAY_SECRET_KEY_FILE: secretFile('scw-secret') })
    expect(p.ref).toBe('scaleway:fr-par/key-1')
    expect(await p.unwrap(await p.wrap(DEK))).toEqual(DEK)
  })
})

describe('remote provider settings', () => {
  it.each([
    ['vault', 'PROXCENTER_KEK_VAULT_ADDR'],
    ['ovh', 'PROXCENTER_KEK_OVH_ENDPOINT'],
    ['scaleway', 'PROXCENTER_KEK_SCALEWAY_KEY_ID'],
  ])('%s names the first missing setting', (kind, name) => {
    expect(() => resolveKekProvider({ PROXCENTER_KEK_PROVIDER: kind })).toThrow(`${name} is required`)
  })

  it('trusts a Vault server signed by the CA given as PEM text (settings card), and only then', async () => {
    const { certPem, keyPem } = await generateSelfSigned({ commonName: '127.0.0.1', sanNames: ['127.0.0.1'] })
    const srv = createTlsServer({ cert: certPem, key: keyPem }, (req, res) => {
      res.setHeader('Content-Type', 'application/json')
      if (req.url === '/v1/auth/approle/login') return json(res, 200, { auth: { client_token: 't' } })
      json(res, 200, { data: { ciphertext: 'vault:v1:x', plaintext: DEK.toString('base64') } })
    })
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve))
    try {
      const env = {
        PROXCENTER_KEK_PROVIDER: 'vault', PROXCENTER_KEK_VAULT_ADDR: `https://127.0.0.1:${(srv.address() as { port: number }).port}`,
        PROXCENTER_KEK_VAULT_KEY: 'k', PROXCENTER_KEK_VAULT_ROLE_ID: 'r', PROXCENTER_KEK_VAULT_SECRET_ID: 's',
      }
      expect((await resolveKekProvider({ ...env, PROXCENTER_KEK_VAULT_CA_PEM: certPem }).unwrap('vault:v1:x')).equals(DEK)).toBe(true)
      await expect(resolveKekProvider(env).unwrap('vault:v1:x')).rejects.toThrow('vault login: request failed')
      expect(() => resolveKekProvider({ ...env, PROXCENTER_KEK_VAULT_CA_PEM: 'not a certificate' })).toThrow('the CA file holds no certificate')
    } finally {
      await new Promise(r => srv.close(r))
    }
  })

  it('refuses a Vault CA file without a certificate, and an unreadable credential', async () => {
    const env = { PROXCENTER_KEK_PROVIDER: 'vault', PROXCENTER_KEK_VAULT_ADDR: 'http://127.0.0.1:1', PROXCENTER_KEK_VAULT_KEY: 'k', PROXCENTER_KEK_VAULT_ROLE_ID: 'r', PROXCENTER_KEK_VAULT_SECRET_ID_FILE: '/nonexistent' }
    expect(() => resolveKekProvider({ ...env, PROXCENTER_KEK_VAULT_CA_FILE: secretFile('not a certificate') })).toThrow('the CA file holds no certificate')
    await expect(resolveKekProvider(env).wrap(DEK)).rejects.toThrow('PROXCENTER_KEK_VAULT_SECRET_ID_FILE cannot be read')
  })
})
