/**
 * A random id made in the browser (a conversation, an idempotency key).
 * `crypto.randomUUID` only exists in a secure context (HTTPS, localhost), and
 * ProxCenter is often reached over plain HTTP on a LAN, where
 * `getRandomValues` still works: 16 random bytes in hex then.
 */
export function randomId(): string {
  const c = globalThis.crypto

  if (typeof c.randomUUID === 'function') return c.randomUUID()

  const bytes = c.getRandomValues(new Uint8Array(16))

  return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
}
