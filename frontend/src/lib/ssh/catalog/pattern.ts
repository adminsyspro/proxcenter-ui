// Command shapes as anchored regular expressions, in the subset JavaScript and
// Go (RE2) read alike: no lookaround, no backreference, no lazy quantifier
// that changes a match. The orchestrator compiles the same strings
// (internal/sshcatalog).

/** Slots a shape may hold. Each one is a value of a known grammar, never free text. */
export const SLOTS = {
  num: '[0-9]+',
  /** A PVE guest id (lib/ssh/validate assertVmid). */
  vmid: '[1-9][0-9]{0,8}',
  /** A PVE node or CRUSH host name (lib/ssh/validate assertNodeName). */
  node: '[a-zA-Z0-9][a-zA-Z0-9._-]{0,62}',
  /** Space-separated OSD ids. */
  osds: '[0-9]+(?: [0-9]+)*',
  /** One single-quoted shell word as shellEscape() writes it ('\'' for a quote inside). */
  sq: `'(?:[^']|'\\\\'')*'`,
  /** An IPv4, IPv6 or host name, as a probe target. */
  addr: '[A-Za-z0-9:][A-Za-z0-9.:_-]{0,252}',
  /** An Open vSwitch interface or bridge name. */
  iface: '[A-Za-z0-9][A-Za-z0-9._-]{0,14}',
  /** A run tag of a detached pveceph job. */
  tag: '[a-z0-9-]{1,64}',
  /** A block device path (pveceph osd create), no dot so no `..`. */
  dev: '/dev/[A-Za-z0-9][A-Za-z0-9/_-]*',
  /** A size in GiB. */
  gib: '[1-9][0-9]*',
  /** A Ceph CRUSH device class. */
  cls: '[a-z0-9_-]{1,32}',
} as const

export type Slot = keyof typeof SLOTS

const SPECIAL = /[.*+?^${}()|[\]\\/]/g

/** The text as a literal pattern. */
export function literal(text: string): string {
  return text.replaceAll(SPECIAL, String.raw`\$&`)
}

/** The asRoot() mark of lib/ssh/sudo, as it appears in a built command. */
const SUDO_MARK = '\u0000sudo\u0000'

/**
 * A shape from a command a builder made with sample values: the text is
 * literal, each sample value becomes its slot, and each asRoot() mark becomes
 * an optional `sudo -n ` (the command as sent to a root account, or to a
 * restricted one). Samples must be values found nowhere else in the command.
 */
export function fromSample(command: string, samples: Record<string, Slot | { raw: string }> = {}): string {
  let pattern = literal(command)

  for (const [value, slot] of Object.entries(samples)) {
    const escaped = literal(value)

    if (!pattern.includes(escaped)) throw new Error(`sample ${JSON.stringify(value)} is not in the command`)
    pattern = pattern.split(escaped).join(`(?:${typeof slot === 'string' ? SLOTS[slot] : slot.raw})`)
  }

  return pattern.split(SUDO_MARK).join('(?:sudo -n )?')
}
