/**
 * Refuses an API path holding a "." or ".." segment. The address drops such a
 * segment, and encodeURIComponent leaves the dots as they are: a name of that
 * form would make the call act on another resource than the one the path names.
 * Read as the address is: tabs and line breaks are ignored, a backslash
 * separates, "%2e" is a dot. The parameters are not part of the path.
 */
export function assertPlainApiPath(path: string): void {
  const segments = path.split(/[?#]/, 1)[0].replaceAll(/[\t\r\n]/g, "").split(/[/\\]/)
  if (segments.some(s => /^(?:\.|%2e){1,2}$/i.test(s))) throw new Error("Invalid path: a name cannot be . or ..")
}
