// The identity the kubectl relay hands the orchestrator with each call: who
// the user is in the cluster (an impersonated name and groups) and which
// token it came with. Signed with a key derived from APP_SECRET; the
// orchestrator (internal/kuberelay/identity.go) checks the same format and
// trusts nothing else: `v1.<payload base64url>.<HMAC-SHA256 base64url>`.

import { createHmac } from 'node:crypto'
import type { AccessGrants } from '../userAccess/plan'

export const IDENTITY_HEADER = 'X-Pxc-Relay-Identity'
/** How long a signed identity is good for. The orchestrator refuses more than 5 minutes. */
export const IDENTITY_LIFETIME_SECONDS = 120
/** The orchestrator's ceiling on the groups of one identity. */
export const MAX_GROUPS = 256

const NAME_PREFIX = 'proxcenter:'
const MAX_NAME_LENGTH = 256
const VERSION = 'v1'

export interface RelayIdentity {
  /** The relay token's id. */
  tid: string
  /** The ProxCenter user's id. */
  uid: string
  email: string
  /** The cluster's tenant. */
  ten: string
  /** The cluster the identity is good for. */
  cid: string
  /** Impersonate-User. */
  user: string
  /** Impersonate-Group. */
  groups: string[]
  /** The kubectl client's address, for the journal. */
  ip: string
  /** Expiry, in seconds since the epoch. */
  exp: number
}

/** The signing key: derived, so APP_SECRET itself signs nothing here. */
export function deriveIdentityKey(appSecret: string): Buffer {
  return createHmac('sha256', appSecret).update('proxcenter k8s relay identity v1').digest()
}

export function signIdentity(key: Buffer, id: RelayIdentity): string {
  const signed = `${VERSION}.${Buffer.from(JSON.stringify(id), 'utf8').toString('base64url')}`
  return `${signed}.${createHmac('sha256', key).update(signed).digest('base64url')}`
}

/** Whether the orchestrator accepts a name: ProxCenter's prefix, printable ASCII, no comma. */
export function validRelayName(s: string): boolean {
  if (!s.startsWith(NAME_PREFIX) || s.length === NAME_PREFIX.length || s.length > MAX_NAME_LENGTH) return false
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    if (c <= 0x20 || c > 0x7e || c === 0x2c) return false
  }
  return true
}

/**
 * The name a user acts under in the cluster: its email, readable in the
 * cluster's own audit log, or its id when the email is not plain ASCII.
 */
export function relayUserName(userId: string, email: string): string {
  const byEmail = `${NAME_PREFIX}user:${email.toLowerCase()}`
  return validRelayName(byEmail) ? byEmail : `${NAME_PREFIX}user-id:${userId}`
}

export const CLUSTER_GROUPS = { 'cluster-admin': `${NAME_PREFIX}cluster-admin`, view: `${NAME_PREFIX}cluster-view` } as const

/** The group that holds `role` in `namespace` (bound there by a RoleBinding of ProxCenter's). */
export const namespaceGroup = (namespace: string, role: string) => `${NAME_PREFIX}ns:${namespace}:${role}`

/** The groups a user's grants come down to: one for the whole cluster, one per namespace. */
export function relayGroups(grants: AccessGrants): string[] {
  const groups: string[] = []
  if (grants.cluster) groups.push(CLUSTER_GROUPS[grants.cluster])
  for (const [ns, role] of Object.entries(grants.namespaces)) groups.push(namespaceGroup(ns, role))
  return groups
}
