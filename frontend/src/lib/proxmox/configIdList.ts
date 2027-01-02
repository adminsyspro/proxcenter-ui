/**
 * `delete` and `revert` of a guest config write are PVE config-id lists,
 * which PVE splits on commas, semicolons, whitespace and NUL. Every check of
 * the config route reads them as comma-separated: a list spelled otherwise,
 * or sent as a JSON array, reached PVE without being checked (#1539). They
 * are rewritten here in the one spelling the checks read, before any check.
 */

const LIST_KEYS = ['delete', 'revert'] as const
// Perl's \s, which PVE splits with, also matches U+0085; the one of JavaScript does not.
const SEPARATORS = /[\0\u0085,;\s]+/

/** Rewrites the lists of `body` in place; returns an error message when one is not a string. */
export function normalizeConfigIdLists(body: Record<string, unknown>): string | null {
  for (const key of LIST_KEYS) {
    if (body[key] === undefined) continue
    const value = body[key]
    if (typeof value !== 'string') return `${key} must be a comma-separated list`
    body[key] = value.split(SEPARATORS).filter(Boolean).join(',')
  }
  return null
}
