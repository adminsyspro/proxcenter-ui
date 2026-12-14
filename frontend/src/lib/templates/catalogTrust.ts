// src/lib/templates/catalogTrust.ts
//
// Which hosts a catalog fetched at runtime may send a Proxmox node to.
//
// The remote catalog is a file on the main branch of the public repository,
// read every day by every installation. Without a bound, whoever can write
// that file decides which URL the nodes download and boot. The bound is the
// catalog shipped inside the build: a remote entry is served only when its
// download URL and its checksum manifest are HTTPS URLs on a host the
// embedded catalog already names. A new vendor host therefore reaches an
// installation with a new ProxCenter version, never with a data refresh.
//
// An operator who points TEMPLATE_CATALOG_URL at a mirror of their own has
// chosen that source on the host itself: its catalog is taken as is.

import type { CloudImageCatalog } from './catalogSchema'
import type { CloudImage } from './cloudImages'

function hostOf(url: string | null | undefined): string | null {
  if (!url) return null
  try {
    return new URL(url).hostname.toLowerCase()
  } catch {
    return null
  }
}

/** Hosts named by a catalog, as download source or checksum manifest. */
export function catalogHosts(catalog: Pick<CloudImageCatalog, 'images'>): Set<string> {
  const hosts = new Set<string>()
  for (const image of catalog.images) {
    for (const host of [hostOf(image.downloadUrl), hostOf(image.checksumUrl)]) {
      if (host) hosts.add(host)
    }
  }

  return hosts
}

// The only shape accepted: after "https://", host characters up to the first
// "/", ":" or the end, then a plain path and query. The node does not parse a
// URL the way Node does: for "https://trusted.host\@evil.example/x", Node
// reads the backslash as a path separator (host trusted.host) while wget
// reads everything before "@" as credentials (host evil.example). With this
// shape there is one reading of the authority, whatever the parser.
const UNAMBIGUOUS_HTTPS_URL = /^https:\/\/[A-Za-z0-9.-]+(:\d+)?(\/[A-Za-z0-9._~%!$&'()*+,;=:@/-]*)?(\?[A-Za-z0-9._~%!$&'()*+,;=:@/?-]*)?$/

function isTrustedUrl(url: string, trusted: Set<string>): boolean {
  if (!UNAMBIGUOUS_HTTPS_URL.test(url)) return false
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return false
  }
  // Credentials in the URL would let "https://trusted.host@evil.example/" pass
  // a naive prefix check; here the parsed hostname decides, and they are
  // refused outright since no vendor mirror needs them.
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return false

  return trusted.has(parsed.hostname.toLowerCase())
}

/** True when both URLs of an image stay on hosts the build already trusts. */
export function isTrustedImage(image: Pick<CloudImage, 'downloadUrl' | 'checksumUrl'>, trusted: Set<string>): boolean {
  if (!isTrustedUrl(image.downloadUrl, trusted)) return false

  return image.checksumUrl == null || isTrustedUrl(image.checksumUrl, trusted)
}

export interface TrustedCatalog {
  catalog: CloudImageCatalog
  /** Slugs whose remote entry was set aside. */
  rejected: string[]
}

/**
 * Bound a remote catalog to the hosts of the embedded one. A rejected entry
 * falls back to the embedded entry of the same slug, so a tampered URL cannot
 * make a shipped image disappear either; a rejected entry the build does not
 * know is dropped. A remote entry without a checksum manifest is rejected the
 * same way, unless the build ships that image without one too: the manifest
 * is what lets Proxmox verify the file.
 */
export function restrictToTrustedHosts(remote: CloudImageCatalog, embedded: CloudImageCatalog): TrustedCatalog {
  const trusted = catalogHosts(embedded)
  const shipped = new Map(embedded.images.map(image => [image.slug, image]))
  const rejected: string[] = []
  const images: CloudImage[] = []

  for (const image of remote.images) {
    const fallback = shipped.get(image.slug)
    // No manifest, no checksum for Proxmox to enforce: refused for an image
    // the build ships with one, and for an image the build does not know.
    const dropsManifest = !image.checksumUrl && (!fallback || !!fallback.checksumUrl)
    if (isTrustedImage(image, trusted) && !dropsManifest) {
      images.push(image)
      continue
    }
    rejected.push(image.slug)
    if (fallback) images.push(fallback)
  }

  return { catalog: { ...remote, images }, rejected }
}

/** process.env or a plain object standing in for it in tests. */
type EnvLike = Record<string, string | undefined>

function isTruthy(raw: string | undefined): boolean {
  return ['true', '1', 'yes', 'on'].includes((raw ?? '').trim().toLowerCase())
}

/**
 * True when the node must download this catalog image WITHOUT verifying the
 * server certificate. Only an operator can ask for it, on the host, and only
 * for the mirror of their own: TEMPLATE_CATALOG_URL names it and
 * TEMPLATE_CATALOG_INSECURE_TLS=true says its certificate is self-signed
 * (an isolated site). An image on a vendor host the build ships with is
 * verified whatever the setting says.
 */
export function isInsecureMirrorImage(
  image: Pick<CloudImage, 'downloadUrl' | 'checksumUrl'>,
  embedded: Pick<CloudImageCatalog, 'images'>,
  env: EnvLike = process.env,
): boolean {
  if (!(env.TEMPLATE_CATALOG_URL ?? '').trim() || !isTruthy(env.TEMPLATE_CATALOG_INSECURE_TLS)) return false

  return !isTrustedUrl(image.downloadUrl, catalogHosts(embedded))
}
