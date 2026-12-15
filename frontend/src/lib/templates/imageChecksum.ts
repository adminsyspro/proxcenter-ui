// src/lib/templates/imageChecksum.ts
//
// Checksum of a catalog image, read from the vendor's own manifest.
//
// The catalog names a rolling URL ("debian-13-generic-amd64.qcow2"): the file
// behind it changes every few weeks, so a checksum cannot live in the catalog.
// Each vendor publishes a manifest next to the image (SHA256SUMS, SHA512SUMS,
// CHECKSUM, <file>.sha256). ProxCenter reads it over verified TLS at deploy
// time and hands the value to Proxmox, which refuses the file when it does
// not match. The node then no longer has to trust the mirror it was sent to.

import { ProxyAgent, type Dispatcher } from 'undici'

import { APP_VERSION } from '@/config/version'

export const CHECKSUM_FETCH_TIMEOUT_MS = 15_000
export const CHECKSUM_MANIFEST_MAX_BYTES = 2_097_152

/** Algorithms Proxmox accepts for `checksum-algorithm`, weakest refused here. */
export type ChecksumAlgorithm = 'sha256' | 'sha384' | 'sha512'

export interface ImageChecksum {
  algorithm: ChecksumAlgorithm
  checksum: string
}

const HEX_LENGTH: Record<number, ChecksumAlgorithm> = { 64: 'sha256', 96: 'sha384', 128: 'sha512' }
const BSD_NAMES: Record<string, ChecksumAlgorithm> = { SHA256: 'sha256', SHA384: 'sha384', SHA512: 'sha512' }

// "<hex>  <name>", "<hex> *<name>" (binary mode) and a lone "<hex>".
const GNU_LINE = /^([0-9a-fA-F]{64,128})(?:\s+\*?(\S.*?))?\s*$/
// "SHA256 (<name>) = <hex>"
const BSD_LINE = /^(SHA(?:256|384|512))\s*\((.+)\)\s*=\s*([0-9a-fA-F]{64,128})\s*$/

function toChecksum(hex: string, expected?: ChecksumAlgorithm): ImageChecksum | null {
  const algorithm = HEX_LENGTH[hex.length]
  if (!algorithm || (expected && expected !== algorithm)) return null

  return { algorithm, checksum: hex.toLowerCase() }
}

/** Last path segment of a URL, decoded: the name the manifest lists. */
export function fileNameOfUrl(url: string): string {
  try {
    const segment = new URL(url).pathname.split('/').filter(Boolean).pop() ?? ''

    return decodeURIComponent(segment)
  } catch {
    return ''
  }
}

/**
 * The checksum a manifest publishes for `fileName`, or null when it lists
 * none. A manifest made of one bare hash (`<file>.sha256` on some mirrors)
 * describes the file it sits next to, so the hash is taken as is. MD5 and
 * SHA-1 are never returned: a collision is within reach for both.
 */
export function parseChecksumManifest(text: string, fileName: string): ImageChecksum | null {
  if (!fileName) return null
  const bare: ImageChecksum[] = []
  let entries = 0

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue

    const bsd = BSD_LINE.exec(line)
    if (bsd) {
      entries++
      if (bsd[2].trim() === fileName) return toChecksum(bsd[3], BSD_NAMES[bsd[1]])
      continue
    }

    const gnu = GNU_LINE.exec(line)
    if (!gnu) continue
    entries++
    const name = gnu[2]?.trim()
    if (!name) {
      const found = toChecksum(gnu[1])
      if (found) bare.push(found)
      continue
    }
    // Some manifests list "./name" or a path relative to the directory.
    if (name === fileName || name.split('/').pop() === fileName) return toChecksum(gnu[1])
  }

  return entries === 1 && bare.length === 1 ? bare[0] : null
}

/** Why the checksum of an image could not be established, shown to the operator. */
export class ImageChecksumError extends Error {}

function hostMatchesNoProxy(host: string, noProxy: string): boolean {
  return noProxy.split(',').map(e => e.trim().toLowerCase()).filter(Boolean).some(entry => {
    if (entry === '*') return true
    const suffix = entry.startsWith('.') ? entry : `.${entry}`

    return host === entry.replace(/^\./, '') || host.endsWith(suffix)
  })
}

/**
 * The outbound proxy of the deployment (HTTPS_PROXY, written to .env by the
 * installers), or undefined for a direct connection. The process-wide
 * dispatcher is a plain agent: Proxmox calls must never go through a proxy,
 * so the proxy is opted into here, for a vendor host only.
 */
export function manifestDispatcher(url: string, env: Record<string, string | undefined> = process.env): Dispatcher | undefined {
  const proxy = (env.HTTPS_PROXY ?? env.https_proxy ?? '').trim()
  if (!proxy) return undefined
  let host: string
  try {
    host = new URL(url).hostname.toLowerCase()
  } catch {
    return undefined
  }
  if (hostMatchesNoProxy(host, env.NO_PROXY ?? env.no_proxy ?? '')) return undefined

  return new ProxyAgent({ uri: proxy, allowH2: false })
}

/**
 * undici reports every network failure as a bare "fetch failed" and keeps the
 * useful part (ENOTFOUND, a certificate error) in `cause`: surface it.
 */
function describeFetchError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err)
  const cause = (err as { cause?: { code?: unknown; message?: unknown } } | null)?.cause
  let detail: string | null = null
  if (typeof cause?.code === 'string') detail = cause.code
  else if (typeof cause?.message === 'string') detail = cause.message

  return detail && !message.includes(detail) ? `${message} (${detail})` : message
}

export interface ResolveChecksumOptions {
  fetchImpl?: typeof fetch
  env?: Record<string, string | undefined>
}

/**
 * Read the vendor manifest of an image and return the checksum of the file
 * its download URL names. Throws ImageChecksumError with the reason: the
 * caller must not download an image whose manifest could not be read.
 */
export async function resolveImageChecksum(
  image: { downloadUrl: string; checksumUrl: string | null },
  opts: ResolveChecksumOptions = {},
): Promise<ImageChecksum> {
  const { checksumUrl } = image
  if (!checksumUrl) throw new ImageChecksumError('the image has no checksum manifest')
  if (!/^https:\/\//i.test(checksumUrl)) {
    throw new ImageChecksumError(`the checksum manifest is not served over HTTPS (${checksumUrl})`)
  }
  const fileName = fileNameOfUrl(image.downloadUrl)
  const fetchImpl = opts.fetchImpl ?? fetch
  const dispatcher = manifestDispatcher(checksumUrl, opts.env)

  let text: string
  try {
    const res = await fetchImpl(checksumUrl, {
      method: 'GET',
      headers: { Accept: 'text/plain, */*', 'User-Agent': `ProxCenter/${APP_VERSION}` },
      cache: 'no-store',
      redirect: 'follow',
      signal: AbortSignal.timeout(CHECKSUM_FETCH_TIMEOUT_MS),
      ...(dispatcher ? { dispatcher } : {}),
    } as RequestInit)
    if (!res.ok) throw new ImageChecksumError(`HTTP ${res.status} from ${checksumUrl}`)
    const declared = Number(res.headers.get('content-length') ?? '0')
    if (declared > CHECKSUM_MANIFEST_MAX_BYTES) throw new ImageChecksumError(`the checksum manifest is too large (${declared} bytes)`)
    text = await res.text()
    if (text.length > CHECKSUM_MANIFEST_MAX_BYTES) throw new ImageChecksumError(`the checksum manifest is too large (${text.length} bytes)`)
  } catch (err) {
    if (err instanceof ImageChecksumError) throw err
    throw new ImageChecksumError(`cannot read ${checksumUrl}: ${describeFetchError(err)}`)
  } finally {
    // A ProxyAgent holds a socket pool of its own: one manifest, one agent.
    void (dispatcher as { close?: () => Promise<void> } | undefined)?.close?.().catch(() => undefined)
  }

  const found = parseChecksumManifest(text, fileName)
  if (!found) throw new ImageChecksumError(`${checksumUrl} lists no SHA-256/384/512 checksum for ${fileName}`)

  return found
}
