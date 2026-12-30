/** The fields of a backup job payload that name what it reaches: each is a single name, sent as text. */
const TARGET_FIELDS = ['storage', 'node', 'pool', 'namespace', 'fleecingStorage', 'selectionMode'] as const

/**
 * The error of a backup job payload naming a target with anything but text.
 * The rights and the vDC checks read a name: another type would reach Proxmox
 * unjudged. An absent or null field is not sent.
 */
export function jobTargetError(body: Record<string, unknown> | null): string | null {
  const field = TARGET_FIELDS.find(name => body?.[name] !== undefined && body?.[name] !== null && typeof body?.[name] !== 'string')
  return field ? `${field} must be a string` : null
}
