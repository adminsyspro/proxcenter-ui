// src/lib/templates/imageDownload.ts
//
// Integrity parameters of a download to a Proxmox node (download-url).
//
// Proxmox verifies the server certificate by default and compares the file
// with a checksum when it is given one. ProxCenter used to turn the first off
// and never send the second, so the node trusted whatever answered.

import { isInsecureMirrorImage } from './catalogTrust'
import { EMBEDDED_CATALOG } from './cloudImages'
import { resolveImageChecksum, type ResolveChecksumOptions } from './imageChecksum'

export interface DownloadIntegrityParams {
  'verify-certificates': '0' | '1'
  checksum?: string
  'checksum-algorithm'?: string
}

/**
 * A catalog image: certificate verified, and the checksum the vendor
 * publishes for the file. Throws (ImageChecksumError) when the image has a
 * manifest that cannot be read: an unverifiable image is not downloaded.
 */
export interface CatalogDownloadOptions extends ResolveChecksumOptions {
  /**
   * False when the provider let the nodes skip the certificate check (their
   * proxy re-signs TLS). The vendor checksum is still read by ProxCenter and
   * enforced by Proxmox, so the file itself stays verified.
   */
  nodeTlsVerify?: boolean
}

export async function catalogImageDownloadParams(
  image: { downloadUrl: string; checksumUrl: string | null },
  opts: CatalogDownloadOptions = {},
): Promise<DownloadIntegrityParams> {
  const verify = opts.nodeTlsVerify === false ? '0' : '1'
  // An isolated site that mirrors the images on a server with a self-signed
  // certificate says so on the host (TEMPLATE_CATALOG_INSECURE_TLS): for the
  // images of that mirror only, the download is left as the operator set it.
  if (isInsecureMirrorImage(image, EMBEDDED_CATALOG, opts.env)) return { 'verify-certificates': '0' }
  // A manifest over plain HTTP can only come from an operator's mirror (the
  // default catalog is bound to HTTPS vendor hosts): it proves nothing more
  // than the download it sits next to, so it is not read.
  if (!image.checksumUrl || !/^https:\/\//i.test(image.checksumUrl)) return { 'verify-certificates': verify }
  const { algorithm, checksum } = await resolveImageChecksum(image, opts)

  return { 'verify-certificates': verify, checksum, 'checksum-algorithm': algorithm }
}

/**
 * A custom image: its URL was typed by an administrator and often names an
 * internal server. The certificate is verified unless the image says not to
 * (a self-signed internal mirror). Its checksum URL is not fetched from
 * ProxCenter: that would let whoever edits the image aim the server at an
 * address of their choice.
 */
export function customImageDownloadParams(image: { insecureTls?: boolean | null }): DownloadIntegrityParams {
  return { 'verify-certificates': image.insecureTls ? '0' : '1' }
}
