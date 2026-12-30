import { describe, expect, it, vi } from 'vitest'

import { ImageChecksumError } from './imageChecksum'
import { catalogImageDownloadParams, customImageDownloadParams } from './imageDownload'

const DIGEST = 'ab'.repeat(32)
const IMAGE = {
  downloadUrl: 'https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img',
  checksumUrl: 'https://cloud-images.ubuntu.com/noble/current/SHA256SUMS',
}

describe('catalogImageDownloadParams', () => {
  it('verifies the certificate and carries the checksum the vendor publishes', async () => {
    const fetchImpl = vi.fn(async () => new Response(`${DIGEST} *noble-server-cloudimg-amd64.img\n`)) as unknown as typeof fetch
    await expect(catalogImageDownloadParams(IMAGE, { fetchImpl, env: {} })).resolves.toEqual({
      'verify-certificates': '1',
      checksum: DIGEST,
      'checksum-algorithm': 'sha256',
    })
  })

  it('refuses the download when the manifest cannot be read: no silent fall back to an unverified file', async () => {
    const fetchImpl = vi.fn(async () => new Response('nope', { status: 503 })) as unknown as typeof fetch
    await expect(catalogImageDownloadParams(IMAGE, { fetchImpl, env: {} })).rejects.toBeInstanceOf(ImageChecksumError)
  })

  it('with the provider setting off, the node skips the certificate but the vendor checksum is still enforced', async () => {
    const fetchImpl = vi.fn(async () => new Response(`${DIGEST} *noble-server-cloudimg-amd64.img\n`)) as unknown as typeof fetch
    await expect(catalogImageDownloadParams(IMAGE, { fetchImpl, env: {}, nodeTlsVerify: false })).resolves.toEqual({
      'verify-certificates': '0',
      checksum: DIGEST,
      'checksum-algorithm': 'sha256',
    })
    // And an unreadable manifest still refuses the download.
    const down = vi.fn(async () => new Response('nope', { status: 503 })) as unknown as typeof fetch
    await expect(catalogImageDownloadParams(IMAGE, { fetchImpl: down, env: {}, nodeTlsVerify: false })).rejects.toBeInstanceOf(ImageChecksumError)
  })

  it('still verifies the certificate for an image without a manifest (a mirror catalog), and fetches nothing', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    await expect(catalogImageDownloadParams({ ...IMAGE, checksumUrl: null }, { fetchImpl, env: {} })).resolves.toEqual({ 'verify-certificates': '1' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('catalogImageDownloadParams on an isolated site with a mirror of its own', () => {
  const MIRROR = { TEMPLATE_CATALOG_URL: 'https://mirror.corp.local/catalog.json' }
  const INTERNAL = { downloadUrl: 'https://mirror.corp.local/images/ubuntu.img', checksumUrl: 'https://mirror.corp.local/images/SHA256SUMS' }

  it('verifies the mirror like any server unless the operator says its certificate is self-signed', async () => {
    const fetchImpl = vi.fn(async () => new Response(`${DIGEST}  ubuntu.img\n`)) as unknown as typeof fetch
    await expect(catalogImageDownloadParams(INTERNAL, { fetchImpl, env: MIRROR })).resolves.toMatchObject({ 'verify-certificates': '1', checksum: DIGEST })
  })

  it('TEMPLATE_CATALOG_INSECURE_TLS leaves the images of the mirror unverified, and reads no manifest', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    await expect(catalogImageDownloadParams(INTERNAL, { fetchImpl, env: { ...MIRROR, TEMPLATE_CATALOG_INSECURE_TLS: 'true' } })).resolves.toEqual({ 'verify-certificates': '0' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('never applies to an image on a vendor host, and never without a mirror', async () => {
    const fetchImpl = vi.fn(async () => new Response(`${DIGEST} *noble-server-cloudimg-amd64.img\n`)) as unknown as typeof fetch
    await expect(catalogImageDownloadParams(IMAGE, { fetchImpl, env: { ...MIRROR, TEMPLATE_CATALOG_INSECURE_TLS: 'true' } })).resolves.toMatchObject({ 'verify-certificates': '1', checksum: DIGEST })
    await expect(catalogImageDownloadParams(INTERNAL, { fetchImpl: vi.fn(async () => new Response(`${DIGEST}  ubuntu.img\n`)) as unknown as typeof fetch, env: { TEMPLATE_CATALOG_INSECURE_TLS: 'true' } })).resolves.toMatchObject({ 'verify-certificates': '1' })
  })

  it('does not read a manifest served over plain HTTP, the download stays as the mirror serves it', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch
    const plain = { downloadUrl: 'http://mirror.corp.local/images/ubuntu.img', checksumUrl: 'http://mirror.corp.local/images/SHA256SUMS' }
    await expect(catalogImageDownloadParams(plain, { fetchImpl, env: MIRROR })).resolves.toEqual({ 'verify-certificates': '1' })
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('customImageDownloadParams', () => {
  it('verifies the certificate unless the image says not to', () => {
    expect(customImageDownloadParams({})).toEqual({ 'verify-certificates': '1' })
    expect(customImageDownloadParams({ insecureTls: false })).toEqual({ 'verify-certificates': '1' })
    expect(customImageDownloadParams({ insecureTls: null })).toEqual({ 'verify-certificates': '1' })
    expect(customImageDownloadParams({ insecureTls: true })).toEqual({ 'verify-certificates': '0' })
  })
})
