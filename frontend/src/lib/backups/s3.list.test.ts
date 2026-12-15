import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import * as http from 'node:http'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// The SSRF guard refuses loopback (s3.test.ts proves it): here a plain agent
// lets the request reach a local S3 stand-in, to read what listS3Objects does
// with each answer.
const agentGuards = vi.hoisted(() => [] as unknown[])
vi.mock('@/lib/k8s/server/ssrf', () => ({
  buildGuardedHttpAgent: (opts: { blockAlso?: unknown }) => { agentGuards.push(opts.blockAlso); return new http.Agent() },
  buildGuardedTransport: () => ({ agent: undefined }),
}))

import { deleteS3Object, listS3Objects } from './s3'

let server: Server
let endpoint = ''
let answer: (req: IncomingMessage, res: ServerResponse) => void = () => {}
const seen: { url?: string; auth?: string } = {}

beforeAll(async () => {
  server = createServer((req, res) => { seen.url = req.url; seen.auth = req.headers.authorization; answer(req, res) })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  endpoint = `127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterAll(() => new Promise<void>(r => server.close(() => r())))

const target = () => ({ endpoint, bucket: 'k8s-backups', folder: 'proxcenter', region: '', accessKey: 'AKIA-TEST', secretKey: 's3cr3t', insecure: true, skipTlsVerify: false })

describe('listS3Objects over HTTP', () => {
  it('signs one ListObjectsV2 request and reads its page', async () => {
    answer = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/xml' })
      res.end('<ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>proxcenter/c-1/snap-a</Key><LastModified>2026-12-13T21:19:39.000Z</LastModified><Size>42</Size></Contents></ListBucketResult>')
    }
    expect(await listS3Objects(target(), 'proxcenter/c-1/', new Date('2026-12-15T12:00:00Z'), {}, 10)).toEqual({
      ok: true, truncated: true, objects: [{ key: 'proxcenter/c-1/snap-a', size: 42, lastModified: '2026-12-13T21:19:39.000Z' }],
    })
    expect(seen.url).toBe('/k8s-backups?list-type=2&max-keys=10&prefix=proxcenter%2Fc-1%2F')
    expect(seen.auth).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIA-TEST\/20261215\//)
    expect(seen.auth).not.toContain('s3cr3t')
  })

  it('names a refusal by the store', async () => {
    answer = (_req, res) => { res.writeHead(403); res.end('<Error><Code>AccessDenied</Code></Error>') }
    const r = await listS3Objects(target(), 'proxcenter/c-1/')
    expect(r.ok).toBe(false)
    expect(r).toEqual({ ok: false, code: 'auth_failed', status: 403 })
  })

  it('stops reading an answer larger than a listing can be', async () => {
    answer = (_req, res) => {
      res.writeHead(200)
      const chunk = Buffer.alloc(512 * 1024, 'a')
      let sent = 0
      const push = () => { while (sent < 6 && res.write(chunk)) sent++; if (sent < 6) res.once('drain', push); else res.end() }
      res.on('error', () => {})
      push()
    }
    expect(await listS3Objects(target(), 'proxcenter/c-1/')).toEqual({ ok: false, code: 'bad_response' })
  })
})

describe('deleteS3Object over HTTP', () => {
  it('deletes through an agent given the caller guard', async () => {
    answer = (req, res) => { seen.url = `${req.method} ${req.url}`; res.writeHead(204); res.end() }
    const blockAlso = () => false
    agentGuards.length = 0
    expect(await deleteS3Object(target(), 'proxcenter/c-1/snap-a', new Date(), { blockAlso })).toEqual({ ok: true })
    expect(seen.url).toBe('DELETE /k8s-backups/proxcenter/c-1/snap-a')
    expect(agentGuards).toEqual([blockAlso])
  })

  it('lists through an agent given the caller guard', async () => {
    answer = (_req, res) => { res.writeHead(200); res.end('<ListBucketResult></ListBucketResult>') }
    const blockAlso = () => false
    agentGuards.length = 0
    await listS3Objects(target(), 'proxcenter/', new Date(), { blockAlso })
    expect(agentGuards).toEqual([blockAlso])
  })
})
