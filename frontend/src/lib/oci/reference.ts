/**
 * OCI image references as Proxmox VE 9.1 accepts them for a registry pull:
 * `[host[:port]/]name[/name...][:tag]`. Pure, so the pull dialog checks a
 * reference before it asks the node anything.
 */

const MAX_REFERENCE_LENGTH = 512
const TAG = /^\w[\w.-]{0,127}$/
// A path component as PVE accepts it: lowercase alphanumerics joined by `.`,
// `_`, `__` or dashes. The separator is never empty here, which keeps the
// match linear (PVE's own pattern allows an empty one, same language).
const COMPONENT = /^[a-z\d]+(?:(?:[._]|__|-+)[a-z\d]+)*$/
const HOST_LABEL = /^[a-zA-Z\d-]+$/
const PORT = /^\d{1,5}$/

function isHostLabel(label: string): boolean {
  return HOST_LABEL.test(label) && !label.startsWith('-') && !label.endsWith('-')
}

/** A registry host as PVE accepts it: dotted labels and an optional port. */
function isRegistryHost(segment: string): boolean {
  const colon = segment.indexOf(':')
  const host = colon === -1 ? segment : segment.slice(0, colon)
  if (colon !== -1 && !PORT.test(segment.slice(colon + 1))) return false
  return host.split('.').every(isHostLabel)
}

/** `[host[:port]/]name[/name...]`, without a tag. */
export function isOciRepository(value: string): boolean {
  if (!value || value.length > MAX_REFERENCE_LENGTH) return false
  const segments = value.split('/')
  if (segments.every(s => COMPONENT.test(s))) return true
  return segments.length > 1 && isRegistryHost(segments[0]) && segments.slice(1).every(s => COMPONENT.test(s))
}

export function isOciTag(value: string): boolean {
  return TAG.test(value)
}

/** `repository:tag`, the reference PVE pulls. */
export function isOciImageReference(value: string): boolean {
  if (!value || value.length > MAX_REFERENCE_LENGTH) return false
  const colon = value.lastIndexOf(':')
  // The tag follows the last colon of the last path segment, never a port.
  if (colon === -1 || colon < value.lastIndexOf('/')) return false
  return isOciRepository(value.slice(0, colon)) && isOciTag(value.slice(colon + 1))
}

// Proxmox normalizes the name further; this keeps it a plain file name.
const FILENAME = /^\w[\w.+-]{0,199}$/

/** A target file name for the pulled image (optional in the request). */
export function isOciFilename(value: string): boolean {
  return FILENAME.test(value)
}
