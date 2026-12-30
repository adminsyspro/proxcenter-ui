import { describe, expect, it } from 'vitest'

import type { CloudImageCatalog } from './catalogSchema'
import { catalogHosts, isTrustedImage, restrictToTrustedHosts } from './catalogTrust'
import { EMBEDDED_CATALOG, type CloudImage } from './cloudImages'

function image(slug: string, downloadUrl: string, checksumUrl: string | null = null): CloudImage {
  return {
    slug, name: slug, vendor: 'debian', version: '13', arch: 'amd64', format: 'qcow2', downloadUrl, checksumUrl,
    defaultDiskSize: '20G', minMemory: 512, recommendedMemory: 2048, minCores: 1, recommendedCores: 2,
    ostype: 'l26', tags: [], logoIcon: 'ri-image-line',
  }
}

function catalog(images: CloudImage[]): CloudImageCatalog {
  return { schemaVersion: 1, updatedAt: '2026-12-14', vendors: [{ id: 'debian', name: 'Debian', icon: 'ri-image-line' }], images }
}

const SHIPPED = catalog([
  image('debian-13', 'https://cloud.debian.org/images/cloud/trixie/latest/debian-13-generic-amd64.qcow2', 'https://cloud.debian.org/images/cloud/trixie/latest/SHA512SUMS'),
  image('ubuntu-2404', 'https://cloud-images.ubuntu.com/noble/current/noble-server-cloudimg-amd64.img', 'https://cloud-images.ubuntu.com/noble/current/SHA256SUMS'),
])
const TRUSTED = catalogHosts(SHIPPED)

describe('catalogHosts', () => {
  it('lists the download and manifest hosts of a catalog', () => {
    expect([...TRUSTED].sort()).toEqual(['cloud-images.ubuntu.com', 'cloud.debian.org'])
  })

  it('the shipped catalog only names HTTPS vendor hosts, each image with a manifest', () => {
    for (const img of EMBEDDED_CATALOG.images) {
      expect(img.downloadUrl, img.slug).toMatch(/^https:\/\//)
      expect(img.checksumUrl, img.slug).toMatch(/^https:\/\//)
      expect(isTrustedImage(img, catalogHosts(EMBEDDED_CATALOG)), img.slug).toBe(true)
    }
  })
})

describe('isTrustedImage', () => {
  it.each([
    ['another host', 'https://evil.example/debian-13.qcow2', null],
    ['plain HTTP on a trusted host', 'http://cloud.debian.org/debian-13.qcow2', null],
    ['a trusted host as user name', 'https://cloud.debian.org@evil.example/debian-13.qcow2', null],
    ['a trusted host as sub-domain label', 'https://cloud.debian.org.evil.example/debian-13.qcow2', null],
    ['credentials in the URL', 'https://user:pw@cloud.debian.org/debian-13.qcow2', null],
    ['a manifest on another host', 'https://cloud.debian.org/debian-13.qcow2', 'https://evil.example/SHA512SUMS'],
    ['a manifest over plain HTTP', 'https://cloud.debian.org/debian-13.qcow2', 'http://cloud.debian.org/SHA512SUMS'],
    ['an unparsable URL', 'https://', null],
    // Node reads the backslash as a path separator (host cloud.debian.org);
    // wget, which the node runs, reads "cloud.debian.org\\" as credentials.
    ['a trusted host before a backslash and an @', 'https://cloud.debian.org\\@evil.example/debian-13.qcow2', null],
    ['a backslash anywhere', 'https://cloud.debian.org/images\\debian-13.qcow2', null],
    ['a manifest with the backslash trick', 'https://cloud.debian.org/debian-13.qcow2', 'https://cloud.debian.org\\@evil.example/SHA512SUMS'],
    ['a space or a control character', 'https://cloud.debian.org/debian 13.qcow2', null],
    ['a fragment', 'https://cloud.debian.org/debian-13.qcow2#@evil.example', null],
  ])('refuses %s', (_label, downloadUrl, checksumUrl) => {
    expect(isTrustedImage({ downloadUrl, checksumUrl }, TRUSTED)).toBe(false)
  })

  it('accepts another path on a trusted host, whatever the case of the host', () => {
    expect(isTrustedImage({ downloadUrl: 'https://CLOUD.debian.org/images/cloud/forky/latest/debian-14-generic-amd64.qcow2', checksumUrl: 'https://cloud.debian.org/images/cloud/forky/latest/SHA512SUMS' }, TRUSTED)).toBe(true)
  })
})

describe('restrictToTrustedHosts', () => {
  it('keeps a remote catalog that stays on shipped hosts, new images included', () => {
    const remote = catalog([
      ...SHIPPED.images,
      image('debian-14', 'https://cloud.debian.org/images/cloud/forky/latest/debian-14-generic-amd64.qcow2', 'https://cloud.debian.org/images/cloud/forky/latest/SHA512SUMS'),
    ])
    const out = restrictToTrustedHosts(remote, SHIPPED)
    expect(out.rejected).toEqual([])
    expect(out.catalog.images.map(i => i.slug)).toEqual(['debian-13', 'ubuntu-2404', 'debian-14'])
  })

  it('puts the shipped entry back when a remote entry points a shipped image elsewhere', () => {
    const remote = catalog([
      image('debian-13', 'https://evil.example/debian-13-generic-amd64.qcow2', 'https://evil.example/SHA512SUMS'),
      SHIPPED.images[1],
    ])
    const out = restrictToTrustedHosts(remote, SHIPPED)
    expect(out.rejected).toEqual(['debian-13'])
    expect(out.catalog.images[0]).toEqual(SHIPPED.images[0])
    expect(out.catalog.images[1]).toEqual(SHIPPED.images[1])
  })

  it('drops a remote image the build does not know when it comes without a checksum manifest, even on a trusted host', () => {
    const remote = catalog([...SHIPPED.images, image('debian-14', 'https://cloud.debian.org/images/cloud/forky/latest/debian-14-generic-amd64.qcow2', null)])
    const out = restrictToTrustedHosts(remote, SHIPPED)
    expect(out.rejected).toEqual(['debian-14'])
    expect(out.catalog.images.map(i => i.slug)).toEqual(['debian-13', 'ubuntu-2404'])
  })

  it('keeps a shipped image that the build itself ships without a manifest', () => {
    const noManifest = catalog([image('alpine-old', 'https://cloud.debian.org/alpine-old.qcow2', null)])
    const out = restrictToTrustedHosts(noManifest, noManifest)
    expect(out.rejected).toEqual([])
  })

  it('drops a remote image the build does not know when its host is not trusted', () => {
    const remote = catalog([...SHIPPED.images, image('gentoo', 'https://distfiles.gentoo.example/gentoo.qcow2')])
    const out = restrictToTrustedHosts(remote, SHIPPED)
    expect(out.rejected).toEqual(['gentoo'])
    expect(out.catalog.images.map(i => i.slug)).toEqual(['debian-13', 'ubuntu-2404'])
  })

  it('refuses a remote entry that removes the manifest of a shipped image', () => {
    const remote = catalog([image('debian-13', SHIPPED.images[0].downloadUrl, null), SHIPPED.images[1]])
    const out = restrictToTrustedHosts(remote, SHIPPED)
    expect(out.rejected).toEqual(['debian-13'])
    expect(out.catalog.images[0].checksumUrl).toBe(SHIPPED.images[0].checksumUrl)
  })

  it('keeps the other fields of the remote document', () => {
    const remote = { ...catalog(SHIPPED.images), updatedAt: '2027-01-01' }
    expect(restrictToTrustedHosts(remote, SHIPPED).catalog.updatedAt).toBe('2027-01-01')
  })
})
