/**
 * buildImpersonatingKubeClient against a real HTTPS server: what leaves on the
 * wire is what Kubernetes reads. One Impersonate-Group line per group (a
 * comma-joined value would be ONE unknown group), on every request, and never
 * on the cluster's shared client.
 */
import { describe, it, expect, afterAll } from 'vitest'
import * as https from 'node:https'
import type { IncomingMessage } from 'node:http'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import * as path from 'node:path'
import { CoreV1Api, HttpMethod, KubernetesObjectApi, PatchStrategy, RequestContext, setHeaderOptions } from '@kubernetes/client-node'
import { request } from 'undici'
import { buildImpersonatingKubeClient, buildKubeClient } from './client'

function selfSigned(): { pem: string; key: string; dir: string } {
  const dir = mkdtempSync(path.join(tmpdir(), 'k8s-impersonate-'))
  const keyFile = path.join(dir, 'tls.key')
  const certFile = path.join(dir, 'tls.crt')
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', keyFile, '-out', certFile,
    '-days', '2', '-subj', '/CN=k8s-impersonate-test', '-addext', 'subjectAltName=IP:127.0.0.1',
  ], { stdio: 'ignore' })
  return { pem: readFileSync(certFile, 'utf8'), key: readFileSync(keyFile, 'utf8'), dir }
}

/** The values of a header as the lines the client sent, in order. */
const lines = (req: IncomingMessage, name: string): string[] => {
  const out: string[] = []
  for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i].toLowerCase() === name) out.push(req.rawHeaders[i + 1])
  return out
}

const cleanups: (() => void)[] = []
afterAll(() => { for (const c of cleanups) c() })

interface Seen { method: string; url: string; user: string[]; groups: string[]; authorization: string[] }

async function fixture(): Promise<{ input: any; seen: Seen[] }> {
  const { pem, key, dir } = selfSigned()
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const seen: Seen[] = []
  const server = https.createServer({ key, cert: pem }, (req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', user: lines(req, 'impersonate-user'), groups: lines(req, 'impersonate-group'), authorization: lines(req, 'authorization') })
    req.resume()
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/api/v1') {
      res.end(JSON.stringify({ kind: 'APIResourceList', groupVersion: 'v1', resources: [{ name: 'configmaps', namespaced: true, kind: 'ConfigMap' }] }))
      return
    }
    res.end(JSON.stringify({ apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'c', namespace: 'team' }, data: {} }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  cleanups.push(() => server.close())
  const port = (server.address() as { port: number }).port
  return {
    seen,
    input: { clusterId: `imp-${port}`, credentialVersion: 1, server: `https://127.0.0.1:${port}`, cred: { type: 'token', value: 'pxc-own-token' }, caData: pem, allowLoopbackForTest: true },
  }
}

const AS = { user: 'proxcenter:user:member@lab.test', groups: ['proxcenter:ns:team:edit', 'proxcenter:ns:other:view'] }

describe('buildImpersonatingKubeClient', () => {
  it('every request carries the user and one line per group, over ProxCenter\'s credential', async () => {
    const { input, seen } = await fixture()
    const built = buildImpersonatingKubeClient(input, AS)
    expect(built.ok).toBe(true)
    const api = KubernetesObjectApi.makeApiClient(built.kc!)
    const obj = { apiVersion: 'v1', kind: 'ConfigMap', metadata: { name: 'c', namespace: 'team' }, data: { k: 'v' } }
    await api.read(obj)
    await api.patch(obj, undefined, 'All', 'proxcenter', true, PatchStrategy.ServerSideApply)
    await api.replace(obj, undefined, 'All', 'proxcenter')
    await built.makeApiClient!(CoreV1Api).listNamespacedConfigMap({ namespace: 'team' })

    // Discovery, the read, the apply, the replace, the list: none goes out as ProxCenter itself.
    expect(seen.length).toBeGreaterThanOrEqual(4)
    expect(seen.map(s => s.method)).toEqual(expect.arrayContaining(['GET', 'PATCH', 'PUT']))
    for (const s of seen) {
      expect({ url: s.url, user: s.user, groups: s.groups }).toEqual({ url: s.url, user: [AS.user], groups: AS.groups })
      expect(s.authorization).toEqual(['Bearer pxc-own-token'])
    }
  })

  it('so does what goes out through https, over an identity the caller set itself', async () => {
    const { input, seen } = await fixture()
    const { kc } = buildImpersonatingKubeClient(input, AS)
    const opts: https.RequestOptions = { headers: { 'Impersonate-User': 'system:admin', 'Impersonate-Group': 'system:masters' } }
    await kc!.applyToHTTPSOptions(opts)
    await new Promise((resolve, reject) => { https.get(`${input.server}/api/v1`, opts, res => { res.resume(); res.on('end', resolve) }).on('error', reject) })
    expect(seen.map(s => [s.user, s.groups])).toEqual([[[AS.user], AS.groups]])
  })

  it('replaces an identity set on an API call, whatever its case', async () => {
    const { input, seen } = await fixture()
    const built = buildImpersonatingKubeClient(input, AS)
    await built.makeApiClient!(CoreV1Api).listNamespacedConfigMap({ namespace: 'team' }, setHeaderOptions('impersonate-group', 'system:masters', setHeaderOptions('IMPERSONATE-USER', 'system:admin')))
    expect(seen.map(s => [s.user, s.groups])).toEqual([[[AS.user], AS.groups]])
  })

  it('refuses headers it cannot read rather than send them', async () => {
    const { input, seen } = await fixture()
    const { kc } = buildImpersonatingKubeClient(input, AS)
    const ctx = new RequestContext(`${input.server}/api/v1`, HttpMethod.GET)
    await kc!.applySecurityAuthentication(ctx)
    await expect(request(`${input.server}/api/v1`, { dispatcher: ctx.getDispatcher(), headers: ['Impersonate-Group', 'system:masters'] })).rejects.toThrow(/unexpected headers/)
    expect(seen).toEqual([])
  })

  it('the cluster\'s shared client never impersonates, before or after', async () => {
    const { input, seen } = await fixture()
    const before = buildKubeClient(input)
    await before.makeApiClient!(CoreV1Api).listNamespacedConfigMap({ namespace: 'team' })
    const impersonating = buildImpersonatingKubeClient(input, AS)
    await impersonating.makeApiClient!(CoreV1Api).listNamespacedConfigMap({ namespace: 'team' })
    // The cached client is handed back as it was: the impersonating one is not kept in its place.
    const after = buildKubeClient(input)
    expect(after.kc).toBe(before.kc)
    expect(impersonating.kc).not.toBe(before.kc)
    await after.makeApiClient!(CoreV1Api).listNamespacedConfigMap({ namespace: 'team' })
    expect(seen.map(s => s.user)).toEqual([[], [AS.user], []])
    expect(seen.map(s => s.groups.length)).toEqual([0, 2, 0])
  })

  it('two identities never share a client', async () => {
    const { input, seen } = await fixture()
    const a = buildImpersonatingKubeClient(input, AS)
    const b = buildImpersonatingKubeClient(input, { user: 'proxcenter:user:other@lab.test', groups: ['proxcenter:ns:other:edit'] })
    expect(a.kc).not.toBe(b.kc)
    await b.makeApiClient!(CoreV1Api).listNamespacedConfigMap({ namespace: 'other' })
    await a.makeApiClient!(CoreV1Api).listNamespacedConfigMap({ namespace: 'team' })
    expect(seen.map(s => s.user[0])).toEqual(['proxcenter:user:other@lab.test', AS.user])
    expect(seen[0].groups).toEqual(['proxcenter:ns:other:edit'])
  })

  it.each([
    ['no user', { user: '', groups: ['proxcenter:ns:team:edit'] }],
    ['no group', { user: AS.user, groups: [] }],
    ['a line break in the user', { user: 'proxcenter:user:a\r\nImpersonate-Group: system:masters', groups: ['proxcenter:ns:team:edit'] }],
    ['a line break in a group', { user: AS.user, groups: ['proxcenter:ns:team:edit\nImpersonate-Group: system:masters'] }],
    ['a space in a group', { user: AS.user, groups: ['system:masters proxcenter'] }],
    ['a group that is not text', { user: AS.user, groups: [null as unknown as string] }],
  ])('refuses an identity with %s: no client, nothing sent', async (_label, as) => {
    const { input, seen } = await fixture()
    const built = buildImpersonatingKubeClient(input, as)
    expect(built.ok).toBe(false)
    expect(built.kc).toBeUndefined()
    expect(seen).toEqual([])
  })

  it('refuses a server that is not https', () => {
    const built = buildImpersonatingKubeClient({ clusterId: 'x', credentialVersion: 1, server: 'http://10.0.0.1:6443', cred: { type: 'token', value: 't' } }, AS)
    expect(built.ok).toBe(false)
  })
})
