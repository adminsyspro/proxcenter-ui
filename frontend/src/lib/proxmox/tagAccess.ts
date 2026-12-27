/**
 * PVE datacenter "User Tag Access" and "Registered Tags" (#1208).
 *
 * ProxCenter writes guest tags with the connection's credentials, which PVE
 * treats as a privileged user, so PVE's own check never fires for a
 * ProxCenter user. These helpers replay PVE's rules
 * (PVE::GuestHelpers::get_allowed_tags / assert_tag_permissions) so the
 * routes can apply them on ProxCenter's side.
 */

export type UserTagAllow = 'free' | 'list' | 'existing' | 'none'

export interface TagAccessConfig {
  userAllow: UserTagAllow
  allowList: string[]
  registered: string[]
  /** `case-sensitive` of the tag style: PVE lowercases every tag it writes without it. */
  caseSensitive: boolean
}

export interface TagPolicy {
  /** ProxCenter's equivalent of PVE's Sys.Modify on `/`. */
  privileged: boolean
  userAllow: UserTagAllow
  freeform: boolean
  caseSensitive: boolean
  allowed: Set<string>
  registered: Set<string>
  /** Tags already on a guest the user can see. */
  guestTags: Set<string>
}

export type TagDenial = { tag: string; reason: 'registered' | 'not-allowed' }

/** A PVE boolean, as the string or the object form of a property carries it. */
const TRUE_VALUES = new Set<unknown>([1, true, '1', 'true'])
const USER_ALLOW_MODES = new Set<UserTagAllow>(['free', 'list', 'existing', 'none'])

/** PVE's split_list: tags are separated by `;`, `,` or whitespace. */
export function splitTags(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(splitTags)
  if (value === null || value === undefined) return []
  return String(value).split(/[;,\s]+/).filter(Boolean)
}

/**
 * Whether a value is a list of tags, as Proxmox writes them (its `pve-tag`
 * format). Anything else is not sent: Proxmox also splits its lists on NUL and
 * on spaces only it knows, so the tags it reads would not be the ones checked.
 */
export function isTagList(value: unknown): boolean {
  if (value === null || value === undefined) return true
  if (Array.isArray(value)) return value.every(isTagList)
  return typeof value === 'string' && value.split(/[;, \t\r\n]+/).every(tag => tag === '' || /^[a-z0-9_][a-z0-9_\-+.]*$/i.test(tag))
}

function propertyStringField(value: unknown, field: string): unknown {
  if (value && typeof value === 'object' && !Array.isArray(value)) return (value as Record<string, unknown>)[field]
  if (typeof value !== 'string') return undefined
  for (const part of value.split(',')) {
    const eq = part.indexOf('=')
    if (eq > 0 && part.slice(0, eq).trim() === field) return part.slice(eq + 1)
  }
  return undefined
}

/** Reads the two options from a GET /cluster/options answer (object or string form). */
export function parseTagAccessConfig(options: Record<string, unknown> | null | undefined): TagAccessConfig {
  const access = options?.['user-tag-access']
  const mode = String(propertyStringField(access, 'user-allow') ?? 'free') as UserTagAllow
  return {
    userAllow: USER_ALLOW_MODES.has(mode) ? mode : 'free',
    allowList: splitTags(propertyStringField(access, 'user-allow-list')),
    registered: splitTags(options?.['registered-tags']),
    caseSensitive: TRUE_VALUES.has(propertyStringField(options?.['tag-style'], 'case-sensitive')),
  }
}

/** How PVE will write a tag: lowercased unless the datacenter is case-sensitive. */
function tagSpelling(datacenter: { caseSensitive: boolean }): (tag: string) => string {
  return datacenter.caseSensitive ? tag => tag : tag => tag.toLowerCase()
}

/**
 * Mirrors get_allowed_tags. `visibleGuestTags` are the tags of the guests the
 * user can see, which PVE adds in `free` and `existing` modes.
 */
export function buildTagPolicy(config: TagAccessConfig, privileged: boolean, visibleGuestTags: Iterable<string>): TagPolicy {
  const spell = tagSpelling(config)
  const allowed = new Set<string>()
  const registered = new Set(config.registered.map(spell))
  const guestTags = new Set([...visibleGuestTags].map(spell))
  if (config.userAllow !== 'none' || privileged) config.allowList.forEach(tag => allowed.add(spell(tag)))
  if (config.userAllow === 'free' || config.userAllow === 'existing' || privileged) {
    guestTags.forEach(tag => allowed.add(tag))
  }
  if (privileged) registered.forEach(tag => allowed.add(tag))
  else registered.forEach(tag => allowed.delete(tag))
  return {
    privileged, userAllow: config.userAllow, freeform: config.userAllow === 'free',
    caseSensitive: config.caseSensitive, allowed, registered, guestTags,
  }
}

/** True when the user may add or remove this tag (assert_tag_permissions' single-tag check). */
export function canChangeTag(policy: TagPolicy, rawTag: string): boolean {
  if (policy.privileged) return true
  const tag = tagSpelling(policy)(rawTag)
  if (policy.registered.has(tag)) return false
  return policy.freeform || policy.allowed.has(tag)
}

/**
 * Mirrors assert_tag_permissions: every tag whose count differs between the
 * old and new value must pass the single-tag check. Returns the first denial.
 */
export function findTagDenial(policy: TagPolicy, oldValue: unknown, newValue: unknown): TagDenial | null {
  if (policy.privileged) return null
  const written = (value: unknown) => splitTags(value).map(tagSpelling(policy))
  const tag = changedTags(written(oldValue), written(newValue)).find(t => !canChangeTag(policy, t))
  if (tag === undefined) return null
  return { tag, reason: policy.registered.has(tag) ? 'registered' : 'not-allowed' }
}

/** A tag that puts a guest in a micro-segmentation zone. Any case: Proxmox lowercases what it writes. */
export function isZoneTag(tag: string, prefix: string): boolean {
  return tag.toLowerCase().startsWith(prefix.toLowerCase())
}

/** The tags added or removed between two values, duplicates counted as PVE does. */
export function changedTags(oldValue: unknown, newValue: unknown): string[] {
  const count = (tags: string[]) => tags.reduce((m, t) => m.set(t, (m.get(t) ?? 0) + 1), new Map<string, number>())
  const before = count(splitTags(oldValue))
  const after = count(splitTags(newValue))
  return [...new Set([...before.keys(), ...after.keys()])].filter(t => (before.get(t) ?? 0) !== (after.get(t) ?? 0))
}

/**
 * The tags to write when an editor that was showing `base` asks for `wanted`
 * and the guest now has `current`: only what the user added or removed is
 * applied, so a tag renamed in Proxmox meanwhile is neither lost nor brought
 * back (#1630).
 */
export function mergeTagChange(current: unknown, base: unknown, wanted: unknown): string[] {
  const now = splitTags(current)
  const shown = new Set(splitTags(base))
  const next = splitTags(wanted)
  // Nothing moved in Proxmox: the wanted list as is, which keeps its order.
  if (now.length === shown.size && now.every(tag => shown.has(tag))) return next

  const kept = new Set(next)
  const merged = now.filter(tag => kept.has(tag) || !shown.has(tag))
  return [...new Set([...merged, ...next.filter(tag => !shown.has(tag))])]
}

/** Whether a `tags` change needs the guest tags to be decided. */
export function policyNeedsGuestTags(config: TagAccessConfig, privileged: boolean): boolean {
  return !privileged && config.userAllow === 'existing'
}
