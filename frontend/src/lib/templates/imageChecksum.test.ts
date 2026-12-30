import { describe, expect, it, vi } from 'vitest'

import {
  ImageChecksumError,
  fileNameOfUrl,
  manifestDispatcher,
  parseChecksumManifest,
  resolveImageChecksum,
} from './imageChecksum'

const H256 = 'ce8aacfc51dca2628edfb9961d8523e727f33d76c2c77e2a1b0c9d8e7f6a5b4c'
const OTHER256 = '3b788f8261b332ecda07824479c045a4902bc48619321430a1b2c3d4e5f60718'
const H512 = '8798aa4d5fcda63ffe818fd6bc3b8ee5d8837fe2'.padEnd(128, 'a')

describe('parseChecksumManifest', () => {
  it('reads a GNU manifest in binary mode (Ubuntu SHA256SUMS)', () => {
    const text = `${OTHER256} *noble-server-cloudimg-arm64.img\n${H256} *noble-server-cloudimg-amd64.img\n`
    expect(parseChecksumManifest(text, 'noble-server-cloudimg-amd64.img')).toEqual({ algorithm: 'sha256', checksum: H256 })
  })

  it('reads a GNU manifest in text mode and tells SHA-512 by its length (Debian SHA512SUMS)', () => {
    const text = `${H512}  debian-12-generic-amd64.qcow2\n${'b'.repeat(128)}  debian-12-generic-amd64.raw\n`
    expect(parseChecksumManifest(text, 'debian-12-generic-amd64.qcow2')).toEqual({ algorithm: 'sha512', checksum: H512 })
  })

  it('reads a BSD manifest and skips its comments (Rocky, CentOS CHECKSUM)', () => {
    const text = [
      '# Rocky-9-GenericCloud.latest.x86_64.qcow2: 649199616 bytes',
      `SHA256 (Rocky-9-GenericCloud.latest.x86_64.qcow2) = ${H256}`,
      '# Rocky-9-GenericCloud-Base.latest.x86_64.qcow2: 1 bytes',
      `SHA256 (Rocky-9-GenericCloud-Base.latest.x86_64.qcow2) = ${OTHER256}`,
    ].join('\n')
    expect(parseChecksumManifest(text, 'Rocky-9-GenericCloud.latest.x86_64.qcow2')).toEqual({ algorithm: 'sha256', checksum: H256 })
  })

  it('reads a BSD manifest wrapped in a PGP signature (Fedora CHECKSUM)', () => {
    const text = [
      '-----BEGIN PGP SIGNED MESSAGE-----', 'Hash: SHA256', '',
      '# Fedora-Cloud-Base-Generic-44-1.7.x86_64.qcow2: 583729152 bytes',
      `SHA256 (Fedora-Cloud-Base-Generic-44-1.7.x86_64.qcow2) = ${H256}`,
      '-----BEGIN PGP SIGNATURE-----', 'iQIzBAEBCAAdFiEE', '-----END PGP SIGNATURE-----',
    ].join('\n')
    expect(parseChecksumManifest(text, 'Fedora-Cloud-Base-Generic-44-1.7.x86_64.qcow2')?.checksum).toBe(H256)
  })

  it('takes a manifest made of one bare hash as the hash of the file it sits next to (Alpine .sha512)', () => {
    expect(parseChecksumManifest(`${H512}\n`, 'generic_alpine-3.24.1-x86_64-bios-cloudinit-r0.qcow2')).toEqual({ algorithm: 'sha512', checksum: H512 })
  })

  it('never takes a bare hash out of a manifest that lists other files', () => {
    expect(parseChecksumManifest(`${H256}\n${OTHER256}  other.qcow2\n`, 'wanted.qcow2')).toBeNull()
  })

  it('matches a name listed with a path', () => {
    expect(parseChecksumManifest(`${H256}  ./images/wanted.qcow2\n`, 'wanted.qcow2')?.checksum).toBe(H256)
  })

  it('returns null for a file the manifest does not list, and never a neighbour', () => {
    expect(parseChecksumManifest(`${H256}  debian-13-generic-amd64.qcow2\n`, 'debian-13-generic-amd64.raw')).toBeNull()
    expect(parseChecksumManifest(`${H256}  x-debian-13.qcow2\n`, 'debian-13.qcow2')).toBeNull()
  })

  it('ignores MD5 and SHA-1 digests', () => {
    const md5 = 'd41d8cd98f00b204e9800998ecf8427e'
    const sha1 = 'da39a3ee5e6b4b0d3255bfef95601890afd80709'
    expect(parseChecksumManifest(`${md5}  wanted.qcow2\n${sha1}  wanted.qcow2\n`, 'wanted.qcow2')).toBeNull()
    expect(parseChecksumManifest(`MD5 (wanted.qcow2) = ${md5}\n`, 'wanted.qcow2')).toBeNull()
  })

  it('refuses a BSD line whose digest length contradicts its algorithm', () => {
    expect(parseChecksumManifest(`SHA512 (wanted.qcow2) = ${H256}\n`, 'wanted.qcow2')).toBeNull()
  })

  it('lower-cases the digest and returns null without a file name', () => {
    expect(parseChecksumManifest(`${H256.toUpperCase()}  wanted.qcow2\n`, 'wanted.qcow2')?.checksum).toBe(H256)
    expect(parseChecksumManifest(`${H256}  wanted.qcow2\n`, '')).toBeNull()
  })
})

describe('fileNameOfUrl', () => {
  it('returns the decoded last path segment, without the query', () => {
    expect(fileNameOfUrl('https://cloud.debian.org/images/cloud/trixie/latest/debian-13-generic-amd64.qcow2?x=1')).toBe('debian-13-generic-amd64.qcow2')
    expect(fileNameOfUrl('https://h/a/my%20image.qcow2')).toBe('my image.qcow2')
    expect(fileNameOfUrl('not a url')).toBe('')
  })
})

describe('manifestDispatcher', () => {
  it('goes direct without a proxy and for a host in NO_PROXY', () => {
    expect(manifestDispatcher('https://cloud.debian.org/SHA512SUMS', {})).toBeUndefined()
    expect(manifestDispatcher('https://mirror.corp.local/SHA512SUMS', { HTTPS_PROXY: 'http://proxy:3128', NO_PROXY: 'localhost,.corp.local' })).toBeUndefined()
    expect(manifestDispatcher('https://corp.local/SHA512SUMS', { HTTPS_PROXY: 'http://proxy:3128', NO_PROXY: 'corp.local' })).toBeUndefined()
  })

  it('uses the outbound proxy of the deployment for a vendor host', async () => {
    const dispatcher = manifestDispatcher('https://cloud.debian.org/SHA512SUMS', { https_proxy: 'http://proxy.corp:3128', NO_PROXY: 'localhost,frontend' })
    expect(dispatcher).toBeDefined()
    await (dispatcher as unknown as { close: () => Promise<void> }).close()
  })
})

describe('resolveImageChecksum', () => {
  const image = {
    downloadUrl: 'https://cloud.debian.org/images/cloud/bookworm/latest/debian-12-generic-amd64.qcow2',
    checksumUrl: 'https://cloud.debian.org/images/cloud/bookworm/latest/SHA512SUMS',
  }
  const answering = (body: string, init: ResponseInit = {}) => vi.fn(async () => new Response(body, init)) as unknown as typeof fetch

  it('returns the checksum the manifest publishes for the downloaded file', async () => {
    const fetchImpl = answering(`${H512}  debian-12-generic-amd64.qcow2\n`)
    await expect(resolveImageChecksum(image, { fetchImpl, env: {} })).resolves.toEqual({ algorithm: 'sha512', checksum: H512 })
    expect((fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(image.checksumUrl)
  })

  it.each([
    ['no manifest', { ...image, checksumUrl: null }, answering(''), /no checksum manifest/],
    ['a manifest over plain HTTP', { ...image, checksumUrl: 'http://cloud.debian.org/SHA512SUMS' }, answering(''), /not served over HTTPS/],
    ['an HTTP error', image, answering('gone', { status: 404 }), /HTTP 404/],
    ['a manifest that does not list the file', image, answering(`${H512}  debian-12-nocloud-amd64.qcow2\n`), /lists no SHA-256\/384\/512 checksum for debian-12-generic-amd64\.qcow2/],
    ['an oversized manifest', image, answering('x'.repeat(2_097_153)), /too large/],
  ])('refuses %s', async (_label, img, fetchImpl, message) => {
    await expect(resolveImageChecksum(img, { fetchImpl, env: {} })).rejects.toThrow(message)
    await expect(resolveImageChecksum(img, { fetchImpl, env: {} })).rejects.toBeInstanceOf(ImageChecksumError)
  })

  it('never fetches a manifest that is not HTTPS', async () => {
    const fetchImpl = answering('')
    await resolveImageChecksum({ ...image, checksumUrl: 'http://cloud.debian.org/SHA512SUMS' }, { fetchImpl, env: {} }).catch(() => undefined)
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('reports why the manifest could not be read, with the cause undici hides', async () => {
    const fetchImpl = vi.fn(async () => {
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } })
    }) as unknown as typeof fetch
    await expect(resolveImageChecksum(image, { fetchImpl, env: {} })).rejects.toThrow(/cannot read https:\/\/cloud\.debian\.org\/.*fetch failed \(ENOTFOUND\)/)
  })
})
