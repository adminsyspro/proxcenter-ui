import { afterAll, describe, expect, it } from 'vitest'
import * as https from 'node:https'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { buildKubeClient } from './client'
import { probeNodeRestriction } from './nodeProbe'

const dir = mkdtempSync(path.join(tmpdir(), 'node-probe-'))
execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(dir, 'k.pem'), '-out', path.join(dir, 'c.pem'), '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' })
const keyPem = readFileSync(path.join(dir, 'k.pem'), 'utf8')
const certPem = readFileSync(path.join(dir, 'c.pem'), 'utf8')
const servers: https.Server[] = []
afterAll(() => { servers.forEach(s => s.close()); rmSync(dir, { recursive: true, force: true }) })

async function serve(status: number, message = ''): Promise<{ kc: any; seen: { url?: string; method?: string; headers: Record<string, unknown>; body: string } }> {
  const seen = { headers: {} as Record<string, unknown>, body: '' } as { url?: string; method?: string; headers: Record<string, unknown>; body: string }
  const server = https.createServer({ key: keyPem, cert: certPem }, (req, res) => {
    seen.url = req.url
    seen.method = req.method
    seen.headers = { user: req.headers['impersonate-user'], groups: req.headersDistinct['impersonate-group'] }
    let body = ''
    req.on('data', c => { body += c })
    req.on('end', () => {
      seen.body = body
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(status < 300 ? { kind: 'Node' } : { kind: 'Status', code: status, message }))
    })
  })
  servers.push(server)
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as any).port
  const built = buildKubeClient({ clusterId: `probe-${port}`, credentialVersion: 1, server: `https://127.0.0.1:${port}`, cred: { type: 'token', value: 't' }, caData: certPem, skipCache: true, allowLoopbackForTest: true } as any)
  return { kc: built.kc, seen }
}

describe('probeNodeRestriction', () => {
  it('impersonates the node on this request only and creates nothing (dry run)', async () => {
    const { kc, seen } = await serve(403, 'nodes "pxc-noderestriction-probe" is forbidden: node "cp1" is not allowed to modify node "pxc-noderestriction-probe"')
    expect(await probeNodeRestriction(kc, 'cp1')).toEqual({ state: 'enabled', source: 'probe' })
    expect(seen.method).toBe('POST')
    expect(seen.url).toBe('/api/v1/nodes?dryRun=All')
    expect(seen.headers).toEqual({ user: 'system:node:cp1', groups: ['system:nodes', 'system:authenticated'] })
    expect(JSON.parse(seen.body).metadata.name).toBe('pxc-noderestriction-probe')
  })

  it('fails the check when the cluster accepts the creation', async () => {
    const { kc } = await serve(201)
    expect(await probeNodeRestriction(kc, 'cp1')).toEqual({ state: 'disabled', source: 'probe' })
  })

  it('cannot tell when impersonation or the creation itself is refused', async () => {
    expect(await probeNodeRestriction((await serve(403, 'users "system:node:cp1" is forbidden: User "pxc" cannot impersonate resource "users"')).kc, 'cp1')).toEqual({ state: 'unknown', reason: 'impersonation_denied' })
    expect(await probeNodeRestriction((await serve(403, 'nodes is forbidden: User "system:node:cp1" cannot create resource "nodes" in API group ""')).kc, 'cp1')).toEqual({ state: 'unknown', reason: 'not_authorized' })
    expect(await probeNodeRestriction((await serve(500, 'boom')).kc, 'cp1')).toEqual({ state: 'unknown', reason: 'error' })
  })

  it('cannot tell when the cluster does not answer', async () => {
    const built = buildKubeClient({ clusterId: 'probe-down', credentialVersion: 1, server: 'https://127.0.0.1:1', cred: { type: 'token', value: 't' }, caData: certPem, skipCache: true, allowLoopbackForTest: true } as any)
    expect(await probeNodeRestriction(built.kc as any, 'cp1')).toEqual({ state: 'unknown', reason: 'error' })
  })

  it('stops reading an answer that is too large', async () => {
    const server = https.createServer({ key: keyPem, cert: certPem }, (req, res) => {
      req.resume()
      res.writeHead(403, { 'Content-Type': 'application/json' })
      res.write('{"message":"' + 'x'.repeat(200_000))
      setTimeout(() => res.end('"}'), 5_000)
    })
    servers.push(server)
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
    const port = (server.address() as any).port
    const built = buildKubeClient({ clusterId: `probe-big-${port}`, credentialVersion: 1, server: `https://127.0.0.1:${port}`, cred: { type: 'token', value: 't' }, caData: certPem, skipCache: true, allowLoopbackForTest: true } as any)
    const started = Date.now()
    expect(await probeNodeRestriction(built.kc as any, 'cp1')).toEqual({ state: 'unknown', reason: 'error' })
    expect(Date.now() - started).toBeLessThan(4_000)
  })
})
