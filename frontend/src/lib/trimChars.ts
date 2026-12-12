/**
 * Character trimming without a regular expression: a pattern like /-+$/ backtracks
 * on long runs of the character, these walk the string once.
 */

/** The string without the copies of `ch` (one character) it ends with. */
export function trimEndChar(s: string, ch: string): string {
  let end = s.length
  while (end > 0 && s[end - 1] === ch) end--
  return s.slice(0, end)
}

/** The string without the copies of `ch` (one character) at either end. */
export function trimChar(s: string, ch: string): string {
  let start = 0
  while (start < s.length && s[start] === ch) start++
  return trimEndChar(s.slice(start), ch)
}
