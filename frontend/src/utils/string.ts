export const ensurePrefix = (str: string, prefix: string) => (str.startsWith(prefix) ? str : `${prefix}${str}`)
export const withoutSuffix = (str: string, suffix: string) => (str.endsWith(suffix) ? str.slice(0, -suffix.length) : str)
export const withoutPrefix = (str: string, prefix: string) => (str.startsWith(prefix) ? str.slice(prefix.length) : str)

// The helpers below scan with a loop rather than a `/x+$/`-style regex: an
// unanchored run quantifier backtracks quadratically on long inputs.

/** Drop every trailing character found in `chars`. */
export function stripTrailing(s: string, chars: string): string {
  let end = s.length
  while (end > 0 && chars.includes(s[end - 1])) end--
  return s.slice(0, end)
}

/** Drop every leading character found in `chars`. */
export function stripLeading(s: string, chars: string): string {
  let start = 0
  while (start < s.length && chars.includes(s[start])) start++
  return s.slice(start)
}

/** The text before the first `marker`, or the whole text when there is none. */
export function beforeFirst(s: string, marker: string): string {
  const at = s.indexOf(marker)
  return at === -1 ? s : s.slice(0, at)
}

const isDigit = (c: string) => c >= '0' && c <= '9'

/** The text without a trailing "/<digits>" (a CIDR prefix length), as `s.replace(/\/\d+$/, '')`. */
export function withoutPrefixLength(s: string): string {
  const slash = s.lastIndexOf('/')
  if (slash === -1 || slash === s.length - 1) return s
  for (let i = slash + 1; i < s.length; i++) if (!isDigit(s[i])) return s
  return s.slice(0, slash)
}

/** The text with every regex metacharacter escaped, to match it literally inside a RegExp. */
export function escapeRegExp(s: string): string {
  return s.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)
}
