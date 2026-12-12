/**
 * Names a route passes into a Kubernetes API path. The client encodes a "/"
 * as %2F, which the API server decodes: a name with one walks down the API
 * tree (pt-artex/secrets/x, node/proxy/pods) with ProxCenter's own identity.
 * Checked without a backtracking pattern.
 */

const NAME_CHARS = /^[A-Za-z0-9._:-]{1,253}$/
const ALNUM = /^[A-Za-z0-9]$/
const LABEL_CHARS = /^[a-z0-9-]{1,63}$/

/** The name of an object (ClusterRole names carry ":"): never a separator, never a "." or ".." segment. */
export function isObjectRefName(s: unknown): s is string {
  return typeof s === 'string' && NAME_CHARS.test(s) && ALNUM.test(s[0]) && ALNUM.test(s[s.length - 1])
}

/** A namespace name: a DNS label. */
export function isNamespaceRef(s: unknown): s is string {
  return typeof s === 'string' && LABEL_CHARS.test(s) && !s.startsWith('-') && !s.endsWith('-')
}

/** Whether the optional namespace and name a request gives can go into an API path. */
export function validObjectRef(namespace: string | null | undefined, name: string | null | undefined): boolean {
  return (!namespace || isNamespaceRef(namespace)) && (!name || isObjectRefName(name))
}
