/**
 * The icon of a published application: decoded and encoded again here, so that
 * nothing a guest or a browser made is ever stored or shown as it came.
 */
type Sharp = typeof import('sharp').default

/** Bytes, as received. */
export const ICON_RECEIVED_MAX = 64 * 1024
const ICON_STORED_MAX = 6 * 1024
const SIDE = 64
/** A few KiB can hold a picture that takes gigabytes once decoded. */
const RECEIVED_SIDE_MAX = 1024
const URI = 'data:image/png;base64,'

let sharpLoad: Promise<Sharp | null> | undefined

/** Loaded on first use, as in branding/emailLogo.ts: some CPUs refuse it, and applications then have no icon. */
function loadSharp(): Promise<Sharp | null> {
  sharpLoad ??= import('sharp').then(mod => mod.default, err => {
    console.warn('[vdi] applications without icons, sharp cannot be loaded:', String(err instanceof Error ? err.message : err).split('\n')[0])
    return null
  })
  return sharpLoad
}

/** A PNG of 64 px and 6 KiB at most, with nothing but the picture. Null for anything but a PNG that can be read. */
export async function appIcon(source: Buffer): Promise<Buffer | null> {
  if (source.length > ICON_RECEIVED_MAX) return null
  const sharp = await loadSharp()
  if (!sharp) return null
  try {
    const picture = sharp(source, { limitInputPixels: RECEIVED_SIDE_MAX ** 2 })
    const { format, width, height } = await picture.metadata()
    if (format !== 'png' || width > RECEIVED_SIDE_MAX || height > RECEIVED_SIDE_MAX) return null
    picture.resize(SIDE, SIDE, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
    const whole = await picture.clone().png({ compressionLevel: 9 }).toBuffer()
    if (whole.length <= ICON_STORED_MAX) return whole
    // One byte a pixel: under the limit whatever the picture.
    return await picture.clone().png({ compressionLevel: 9, palette: true }).toBuffer()
  } catch {
    return null
  }
}

export const iconUri = (icon: Uint8Array | null) => icon && `${URI}${Buffer.from(icon).toString('base64')}`

/** The icon of an address such as `iconUri` gives; null for any other. */
export async function iconFromUri(uri: string): Promise<Buffer | null> {
  // Measured first: it is not decoded only to be refused.
  if (!uri.startsWith(URI) || uri.length > URI.length + Math.ceil(ICON_RECEIVED_MAX / 3) * 4) return null
  return appIcon(Buffer.from(uri.slice(URI.length), 'base64'))
}
