// The Proxmox identity of a cluster's CSI driver, made with the connection's
// account: the PxcCsi role, a user in the pve realm, a token with privilege
// separation (so the ACL goes to both the user and the token), and ACL
// entries on the chosen storages and the node VMs only. Every step can be
// replayed: what exists is reused, the stored token is never rotated unless
// its secret is lost. When the account may not do a step, the exact pveum
// commands come back instead.
import { pveFetch, PveApplicationError } from '@/lib/proxmox/client'
import type { PveConn } from '@/lib/connections/getConnection'
import { CSI_TOKEN_NAME, CSI_USER_PREFIX, PXC_CSI_PRIVS, PXC_CSI_ROLE, csiUserOf } from './bricks'
import type { CsiIdentity } from './repo'
import { inOrder } from './inOrder'
import { isPveIdentity } from './pveWords'

type Step = 'role' | 'user' | 'token' | 'acl' | 'remove'
/** The privilege a refused step lacks on the connection's account. */
const NEEDS: Record<Step, string> = { role: 'Sys.Modify', user: 'User.Modify', token: 'User.Modify', acl: 'Permissions.Modify', remove: 'User.Modify' }

const enc = encodeURIComponent
const privs = PXC_CSI_PRIVS.join(',')
const form = (o: Record<string, string>) => new URLSearchParams(o)
const pathsOf = (storages: string[], vmids: number[]) => [...storages.map(s => `/storage/${s}`), ...vmids.map(v => `/vms/${v}`)]
const aclCommand = (path: string, user: string, tokenId: string) => `pveum acl modify ${path} --roles ${PXC_CSI_ROLE} --users ${user} --tokens '${tokenId}'`
const aclDeleteCommand = (path: string, user: string, tokenId: string) => `pveum acl delete ${path} --roles ${PXC_CSI_ROLE} --users ${user} --tokens '${tokenId}'`

function messageOf(cause: unknown): string {
  if (cause instanceof Error) return cause.message
  return typeof cause === 'string' ? cause : 'Proxmox refused the step'
}

class StepError extends Error {
  constructor(readonly step: Step, readonly cause: unknown) {
    super(messageOf(cause))
  }
}

const refused = (e: StepError) => e.cause instanceof PveApplicationError && (e.cause.statusCode === 401 || e.cause.statusCode === 403)

async function step<T>(name: Step, run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (e) {
    throw new StepError(name, e)
  }
}

export interface IdentityTarget { pveUser: string; tokenId: string; storages: string[]; vmids: number[] }

/**
 * The pveum commands for an identity made or cleaned by hand. Removing goes
 * through the ACL entries first: Proxmox drops a user's own entries with it,
 * not its token's.
 */
export function csiIdentityCommands(id: IdentityTarget, kind: 'acl' | 'remove'): string[] {
  // Pasted as root on a Proxmox node: no command for an identity whose words
  // are not Proxmox identifiers (what is left is still listed by its caller).
  if (!isPveIdentity(id)) return []
  const paths = pathsOf(id.storages, id.vmids)
  if (kind === 'remove') return [...paths.map(p => aclDeleteCommand(p, id.pveUser, id.tokenId)), `pveum user delete ${id.pveUser}`]
  return paths.map(p => aclCommand(p, id.pveUser, id.tokenId))
}

type Made = { role: boolean; user: boolean; token: boolean }

/** The commands of the steps still missing, the ACL always (re-running it is harmless). */
function createCommands(id: IdentityTarget, made: Made): string[] {
  if (!isPveIdentity(id)) return []
  return [
    ...(made.role ? [] : [`pveum role add ${PXC_CSI_ROLE} --privs "${privs}"`]),
    // No cluster name here: a name is free text, the user id already carries its slug.
    ...(made.user ? [] : [`pveum user add ${id.pveUser} --comment "ProxCenter CSI driver"`]),
    ...(made.token ? [] : [`pveum user token add ${id.pveUser} ${CSI_TOKEN_NAME} --privsep 1`]),
    ...csiIdentityCommands(id, 'acl'),
  ]
}

export type EnsureResult =
  | { ok: true; identity: CsiIdentity; missing?: undefined; commands?: undefined; partial?: undefined; error?: undefined }
  | { ok: false; missing: string[]; commands: string[]; partial: string[]; error?: string; identity?: CsiIdentity }

interface AclEntry { path: string; roleid: string; ugid: string }

const sameSet = (a: readonly string[], b: readonly string[]) => [...a].sort((x, y) => x.localeCompare(y)).join(',') === [...b].sort((x, y) => x.localeCompare(y)).join(',')
const grant = (conn: PveConn, path: string, user: string, tokenId: string, remove = false) =>
  step('acl', () => pveFetch(conn, '/access/acl', { method: 'PUT', body: form({ path, roles: PXC_CSI_ROLE, users: user, tokens: tokenId, ...(remove ? { delete: '1' } : {}) }) }))

/** The PxcCsi role, made or brought to the privileges the driver needs. */
async function ensureRole(conn: PveConn, partial: string[]): Promise<void> {
  const roles = await step('role', () => pveFetch<{ roleid: string; privs?: string }[]>(conn, '/access/roles'))
  const role = roles.find(r => r.roleid === PXC_CSI_ROLE)
  if (!role) {
    await step('role', () => pveFetch(conn, '/access/roles', { method: 'POST', body: form({ roleid: PXC_CSI_ROLE, privs }) }))
    partial.push(`role ${PXC_CSI_ROLE}`)
  } else if (!sameSet((role.privs ?? '').split(','), PXC_CSI_PRIVS)) {
    await step('role', () => pveFetch(conn, `/access/roles/${PXC_CSI_ROLE}`, { method: 'PUT', body: form({ privs }) }))
  }
}

async function ensureUser(conn: PveConn, pveUser: string, clusterName: string, partial: string[]): Promise<void> {
  const users = await step('user', () => pveFetch<{ userid: string }[]>(conn, '/access/users'))
  if (users.some(u => u.userid === pveUser)) return
  await step('user', () => pveFetch(conn, '/access/users', { method: 'POST', body: form({ userid: pveUser, comment: `ProxCenter CSI driver of ${clusterName}` }) }))
  partial.push(`user ${pveUser}`)
}

/** A new token; one whose secret is lost cannot be read back, so it is replaced. */
async function makeToken(conn: PveConn, pveUser: string): Promise<string> {
  const tokenPath = `/access/users/${enc(pveUser)}/token/${CSI_TOKEN_NAME}`
  const create = () => pveFetch<{ value: string }>(conn, tokenPath, { method: 'POST', body: form({ privsep: '1', comment: 'ProxCenter CSI driver' }) })
  const made = await step('token', async () => {
    try {
      return await create()
    } catch (e) {
      // Proxmox answers a token that exists with a plain error (HTTP 500, "Token already exists.").
      if (!(e instanceof PveApplicationError) || !/already exists/i.test(e.message)) throw e
      await pveFetch(conn, tokenPath, { method: 'DELETE' })
      return create()
    }
  })
  return made.value
}

/**
 * The ACL entries on the storages and the node VMs, for the user and its
 * token, one write at a time; the paths a previous install covered and this
 * one does not are revoked.
 */
async function ensureAcl(conn: PveConn, target: IdentityTarget, previous: string[]): Promise<void> {
  const acl = await step('acl', () => pveFetch<AclEntry[]>(conn, '/access/acl'))
  const has = (path: string, ugid: string) => acl.some(a => a.path === path && a.roleid === PXC_CSI_ROLE && a.ugid === ugid)
  const wanted = pathsOf(target.storages, target.vmids)
  const missing = wanted.filter(path => !(has(path, target.pveUser) && has(path, target.tokenId)))
  await inOrder(missing, path => grant(conn, path, target.pveUser, target.tokenId))
  const dropped = previous.filter(path => !wanted.includes(path) && (has(path, target.pveUser) || has(path, target.tokenId)))
  await inOrder(dropped, path => grant(conn, path, target.pveUser, target.tokenId, true))
}

export async function ensureCsiIdentity(conn: PveConn, input: { clusterName: string; clusterId: string; storages: string[]; vmids: number[]; existing: Partial<CsiIdentity> | null }): Promise<EnsureResult> {
  // Only an identity ProxCenter made is reused: a token pasted by hand belongs to the admin.
  const ours = input.existing?.managed && input.existing.pveUser ? input.existing : null
  const pveUser = ours?.pveUser ?? csiUserOf(input.clusterName, input.clusterId)
  const tokenId = `${pveUser}!${CSI_TOKEN_NAME}`
  const target: IdentityTarget = { pveUser, tokenId, storages: input.storages, vmids: input.vmids }
  const previous = ours ? pathsOf(ours.storages ?? [], ours.vmids ?? []) : []
  const partial: string[] = []
  const made: Made = { role: false, user: false, token: false }
  let secret = ours?.tokenId === tokenId ? ours.secret : undefined
  const identityWith = (value: string): CsiIdentity => ({ connectionId: conn.id, pveUser, tokenId, secret: value, managed: true, storages: input.storages, vmids: input.vmids })
  try {
    await ensureRole(conn, partial)
    made.role = true
    await ensureUser(conn, pveUser, input.clusterName, partial)
    made.user = true
    if (!secret) {
      secret = await makeToken(conn, pveUser)
      partial.push(`token ${tokenId}`)
    }
    made.token = true
    await ensureAcl(conn, target, previous)
  } catch (e) {
    if (!(e instanceof StepError)) throw e
    return {
      ok: false,
      missing: refused(e) ? [NEEDS[e.step]] : [],
      commands: createCommands(target, made),
      partial,
      ...(refused(e) ? {} : { error: e.message }),
      ...(secret ? { identity: identityWith(secret) } : {}),
    }
  }
  return { ok: true, identity: identityWith(secret) }
}

export type SyncResult =
  | { ok: true; identity: CsiIdentity; added: string[]; removed: string[]; missing?: undefined; commands?: undefined }
  | { ok: false; missing: string[]; commands: string[]; identity?: undefined; added?: undefined; removed?: undefined }

/** Follows the node VMs and storages of the cluster: ACLs added and removed. */
export async function syncCsiAcl(conn: PveConn, identity: CsiIdentity, next: { storages: string[]; vmids: number[] }): Promise<SyncResult> {
  const before = new Set(pathsOf(identity.storages, identity.vmids))
  const after = pathsOf(next.storages, next.vmids)
  const added = after.filter(p => !before.has(p))
  const removed = [...before].filter(p => !after.includes(p))
  try {
    // One write at a time: the Proxmox API answers with three workers.
    await inOrder(added, path => grant(conn, path, identity.pveUser, identity.tokenId))
    await inOrder(removed, path => grant(conn, path, identity.pveUser, identity.tokenId, true))
  } catch (e) {
    if (!(e instanceof StepError)) throw e
    return { ok: false, missing: refused(e) ? [NEEDS.acl] : [], commands: csiIdentityCommands({ ...identity, ...next }, 'acl') }
  }
  return { ok: true, identity: { ...identity, ...next }, added, removed }
}

/**
 * Removes the ACL entries of the user and its token (Proxmox drops the user's
 * with it, not the token's: they stayed behind at the lab, 03/12), then the
 * user and its token, then the role when nothing else uses it. Only a user
 * ProxCenter made (pxc-csi-...) is ever removed.
 */
export async function removeCsiIdentity(conn: PveConn, identity: IdentityTarget): Promise<{ removed: string[]; left: string[]; commands: string[] }> {
  if (!identity.pveUser.startsWith(CSI_USER_PREFIX)) {
    return { removed: [], left: [`user ${identity.pveUser}`], commands: csiIdentityCommands(identity, 'remove') }
  }
  const removed: string[] = []
  const left: string[] = []
  const paths = pathsOf(identity.storages, identity.vmids)
  // One write at a time; a refusal here is said, and the user still goes below.
  const revoked = await inOrder(paths, path => grant(conn, path, identity.pveUser, identity.tokenId, true)).then(() => true, () => false)
  if (!revoked) left.push(`acl ${identity.tokenId}`)
  try {
    await step('remove', () => pveFetch(conn, `/access/users/${enc(identity.pveUser)}`, { method: 'DELETE' }))
    removed.push(`user ${identity.pveUser}`)
  } catch {
    const commands = revoked ? [`pveum user delete ${identity.pveUser}`] : csiIdentityCommands(identity, 'remove')
    return { removed, left: [...left, `user ${identity.pveUser}`], commands }
  }
  try {
    const acl = await pveFetch<AclEntry[]>(conn, '/access/acl')
    if (!acl.some(a => a.roleid === PXC_CSI_ROLE)) {
      await pveFetch(conn, `/access/roles/${PXC_CSI_ROLE}`, { method: 'DELETE' })
      removed.push(`role ${PXC_CSI_ROLE}`)
    }
  } catch {
    // The role is shared by every cluster's driver: leaving it costs nothing.
  }
  return { removed, left, commands: revoked ? [] : paths.map(p => aclDeleteCommand(p, identity.pveUser, identity.tokenId)) }
}
