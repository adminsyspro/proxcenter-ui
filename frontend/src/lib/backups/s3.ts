// The S3 targets a tenant keeps backups in (etcd snapshots today): their
// rules, and the one call ProxCenter makes to them itself, a read-only check
// that the keys open the bucket (ListObjectsV2, one key at most). Signed with
// AWS Signature V4, path-style, so any S3-compatible store answers (MinIO,
// Ceph RGW, OVHcloud, Scaleway). The call goes through the SSRF guard of the
// cluster clients: private networks allowed, loopback, link-local and cloud
// metadata refused; 10 s; no redirect followed.

import { createHash, createHmac } from 'node:crypto'
import * as http from 'node:http'
import * as https from 'node:https'
import { buildGuardedHttpAgent, buildGuardedTransport } from '@/lib/k8s/server/ssrf'
import { byCodeUnit } from '@/lib/codeUnitOrder'

export interface S3Target {
  endpoint: string
  bucket: string
  region: string
  folder: string
  insecure: boolean
  skipTlsVerify: boolean
  accessKey: string
  secretKey: string
}

/** host[:port], no scheme, no path: what k3s takes as --etcd-s3-endpoint. */
const HOST = /^[A-Za-z0-9]([A-Za-z0-9.-]{0,251}[A-Za-z0-9])?(:[0-9]{1,5})?$/
const BUCKET = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/
const FOLDER = /^[A-Za-z0-9!_.*'()-]+(\/[A-Za-z0-9!_.*'()-]+)*$/
const REGION = /^[a-z0-9-]{1,32}$/
const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,62}$/

export type S3FieldError = 'name' | 'endpoint' | 'bucket' | 'folder' | 'region' | 'accessKey' | 'secretKey'

/** The first field the target gets wrong, or null. The same rules as the orchestrator's. */
export function targetFieldError(t: Partial<S3Target> & { name?: string }, opts: { requireSecret: boolean }): S3FieldError | null {
  if (t.name !== undefined && !NAME.test(t.name)) return 'name'
  if (!t.endpoint || !HOST.test(t.endpoint)) return 'endpoint'
  if (!t.bucket || !BUCKET.test(t.bucket)) return 'bucket'
  if (t.folder && !FOLDER.test(t.folder)) return 'folder'
  if (t.region && !REGION.test(t.region)) return 'region'
  if (!t.accessKey || t.accessKey.length > 256 || /[\r\n]/.test(t.accessKey)) return 'accessKey'
  if (opts.requireSecret && (!t.secretKey || t.secretKey.length > 256 || /[\r\n]/.test(t.secretKey))) return 'secretKey'
  return null
}

/**
 * The folder a cluster writes under inside a target:
 * <folder>/<cluster name>-<end of its id>. The id keeps a cluster created
 * again under the same name away from the snapshots of the one before: they
 * cannot be restored into it (another token, another CA).
 */
export function clusterFolder(targetFolder: string, clusterName: string, clusterId: string): string {
  const own = `${clusterName}-${clusterId.slice(-8)}`
  return targetFolder ? `${targetFolder}/${own}` : own
}

const sha256 = (data: string) => createHash('sha256').update(data, 'utf8').digest('hex')
const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data, 'utf8').digest()

/** RFC 3986 encoding, as SigV4 wants it (unreserved kept, everything else %XX). */
function uriEncode(s: string, keepSlash = false): string {
  return [...Buffer.from(s, 'utf8')].map(b => {
    const c = String.fromCodePoint(b)
    if (/[A-Za-z0-9\-._~]/.test(c) || (keepSlash && c === '/')) return c
    return `%${b.toString(16).toUpperCase().padStart(2, '0')}`
  }).join('')
}

export interface SignInput {
  method: string
  host: string
  path: string
  query: Record<string, string>
  region: string
  accessKey: string
  secretKey: string
  /** yyyymmddThhmmssZ */
  amzDate: string
  payloadHash: string
}

/** The Authorization header of a request signed with AWS Signature V4 (service s3). */
export function signV4(i: SignInput): string {
  const date = i.amzDate.slice(0, 8)
  const query = Object.keys(i.query).sort(byCodeUnit).map(k => `${uriEncode(k)}=${uriEncode(i.query[k])}`).join('&')
  const headers = `host:${i.host}\nx-amz-content-sha256:${i.payloadHash}\nx-amz-date:${i.amzDate}\n`
  const signed = 'host;x-amz-content-sha256;x-amz-date'
  const canonical = [i.method, uriEncode(i.path, true), query, headers, signed, i.payloadHash].join('\n')
  const scope = `${date}/${i.region}/s3/aws4_request`
  const toSign = ['AWS4-HMAC-SHA256', i.amzDate, scope, sha256(canonical)].join('\n')
  const key = hmac(hmac(hmac(hmac(`AWS4${i.secretKey}`, date), i.region), 's3'), 'aws4_request')
  const signature = createHmac('sha256', key).update(toSign, 'utf8').digest('hex')
  return `AWS4-HMAC-SHA256 Credential=${i.accessKey}/${scope}, SignedHeaders=${signed}, Signature=${signature}`
}

export type S3CheckCode = 'auth_failed' | 'not_found' | 'wrong_region' | 'unreachable' | 'timeout' | 'tls' | 'blocked' | 'bad_response'
export type S3CheckResult = { ok: true } | { ok: false; code: S3CheckCode; status?: number }

const TIMEOUT_MS = 10_000
const EMPTY_SHA256 = sha256('')
const TLS_CODES = /CERT|SELF_SIGNED|TLS|SSL/

/** One signed request to a target, path-style: its status, or why it could not be made. */
/** Addresses refused on top of the SSRF policy (a tenant's target: the provider's infrastructure). */
export interface S3Guard { blockAlso?: (ip: string) => boolean }

/** The most of a response body read (a ListObjectsV2 page of 1 000 keys is about 300 KiB). */
const MAX_BODY_BYTES = 2 * 1024 * 1024

function s3Request(t: S3Target, method: 'GET' | 'DELETE', path: string, query: Record<string, string>, now: Date, guard: S3Guard = {}, readBody = false): Promise<{ status: number; body?: string } | { code: S3CheckCode }> {
  const amzDate = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
  const region = t.region || 'us-east-1'
  const authorization = signV4({ method, host: t.endpoint, path, query, region, accessKey: t.accessKey, secretKey: t.secretKey, amzDate, payloadHash: EMPTY_SHA256 })
  const search = Object.keys(query).sort(byCodeUnit).map(k => `${uriEncode(k)}=${uriEncode(query[k])}`).join('&')
  const [hostname, port] = t.endpoint.split(':')
  const client = t.insecure ? http : https
  const agent = t.insecure ? buildGuardedHttpAgent({ blockAlso: guard.blockAlso }) : (buildGuardedTransport({ insecure: t.skipTlsVerify, blockAlso: guard.blockAlso }).agent as https.Agent)
  return new Promise(resolve => {
    const req = client.request({
      method, hostname, port: port ? Number(port) : undefined, path: uriEncode(path, true) + (search ? `?${search}` : ''), agent, timeout: TIMEOUT_MS,
      headers: { Host: t.endpoint, 'x-amz-date': amzDate, 'x-amz-content-sha256': EMPTY_SHA256, Authorization: authorization, 'User-Agent': 'ProxCenter' },
    }, res => {
      if (!readBody) {
        res.resume()
        res.on('end', () => resolve({ status: res.statusCode ?? 0 }))
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (c: Buffer) => {
        size += c.length
        if (size > MAX_BODY_BYTES) { req.destroy(); resolve({ code: 'bad_response' }); return }
        chunks.push(c)
      })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('timeout', () => { req.destroy(); resolve({ code: 'timeout' }) })
    req.on('error', (e: NodeJS.ErrnoException) => {
      if (e?.message?.startsWith('SSRF guard')) resolve({ code: 'blocked' })
      else if (TLS_CODES.test(e?.code ?? '')) resolve({ code: 'tls' })
      else resolve({ code: 'unreachable' })
    })
    req.end()
  })
}

function failureOf(status: number): S3CheckResult {
  if (status === 401 || status === 403) return { ok: false, code: 'auth_failed', status }
  if (status === 404) return { ok: false, code: 'not_found', status }
  if (status === 301 || status === 400) return { ok: false, code: 'wrong_region', status }
  return { ok: false, code: 'bad_response', status }
}

/** Whether the keys of a target open its bucket: one ListObjectsV2, at most one key read. */
export async function checkS3Target(t: S3Target, now: Date = new Date(), guard: S3Guard = {}): Promise<S3CheckResult> {
  const query: Record<string, string> = { 'list-type': '2', 'max-keys': '1' }
  if (t.folder) query.prefix = `${t.folder}/`
  const r = await s3Request(t, 'GET', `/${t.bucket}`, query, now, guard)
  if ('code' in r) return { ok: false, code: r.code }
  return r.status >= 200 && r.status < 300 ? { ok: true } : failureOf(r.status)
}

/** Deletes one object of a target (`key` inside the bucket). An object already gone counts as deleted. */
export async function deleteS3Object(t: S3Target, key: string, now: Date = new Date(), guard: S3Guard = {}): Promise<S3CheckResult> {
  if (!key || key.split('/').some(p => p === '' || p === '.' || p === '..')) return { ok: false, code: 'bad_response' }
  const r = await s3Request(t, 'DELETE', `/${t.bucket}/${key}`, {}, now, guard)
  if ('code' in r) return { ok: false, code: r.code }
  return (r.status >= 200 && r.status < 300) || r.status === 404 ? { ok: true } : failureOf(r.status)
}

/** One object of a bucket, as ListObjectsV2 gives it. */
export interface S3Object { key: string; size: number; lastModified: string | null }

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
const xmlText = (v: string) => v.replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) => XML_ENTITIES[e])
const tag = (xml: string, name: string) => {
  const m = new RegExp(`<${name}>([^<]*)</${name}>`).exec(xml)
  return m ? xmlText(m[1]) : null
}

/** The objects whose key starts with prefix: one ListObjectsV2 page of at most maxKeys (truncated says more exist). */
export async function listS3Objects(t: S3Target, prefix: string, now: Date = new Date(), guard: S3Guard = {}, maxKeys = 1000): Promise<{ ok: true; objects: S3Object[]; truncated: boolean } | { ok: false; code: S3CheckCode; status?: number }> {
  const query: Record<string, string> = { 'list-type': '2', 'max-keys': String(maxKeys), prefix }
  const r = await s3Request(t, 'GET', `/${t.bucket}`, query, now, guard, true)
  if ('code' in r) return { ok: false, code: r.code }
  if (r.status < 200 || r.status >= 300) return failureOf(r.status) as { ok: false; code: S3CheckCode; status?: number }
  return { ok: true, ...parseListObjects(r.body ?? '') }
}

/** The objects of a ListObjectsV2 answer, and whether more exist. */
export function parseListObjects(body: string): { objects: S3Object[]; truncated: boolean } {
  const objects: S3Object[] = []
  for (const chunk of body.split('<Contents>').slice(1)) {
    const entry = chunk.split('</Contents>')[0]
    const key = tag(entry, 'Key')
    if (!key) continue
    const size = Number(tag(entry, 'Size'))
    objects.push({ key, size: Number.isFinite(size) ? size : 0, lastModified: tag(entry, 'LastModified') })
  }
  return { objects, truncated: tag(body, 'IsTruncated') === 'true' }
}
