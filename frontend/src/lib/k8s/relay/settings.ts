// Turning the kubectl relay of a cluster on and off. On: ProxCenter's
// credential must be allowed to impersonate (or every call would be refused
// by the cluster), and the two cluster-wide bindings are written. Off: the
// cluster refuses the relay at once, every token is taken back with its open
// calls, and the bindings the relay wrote are deleted.

import { prisma } from '@/lib/db/prisma'
import { getClusterWithCredential } from '../repository'
import { credToInput } from '../orchestrator'
import { canImpersonate, ensureClusterBindings, removeRelayBindings, RELAY_LABEL } from '../server/relayBindings'
import { forgetClusterBindings } from './bindingCache'
import { revokeRelayTokens } from './tokens'

export const RETENTION_DAYS_MIN = 1
export const RETENTION_DAYS_MAX = 365
export const RETENTION_DAYS_DEFAULT = 90

export const validRetentionDays = (v: unknown): v is number =>
  Number.isInteger(v) && (v as number) >= RETENTION_DAYS_MIN && (v as number) <= RETENTION_DAYS_MAX

export type EnableError = 'not_found' | 'impersonate_forbidden' | 'unreachable'

async function clusterInput(tenantId: string, clusterId: string) {
  const found = await getClusterWithCredential(tenantId, clusterId)
  if (!found) return null
  return credToInput({ clusterId, credentialVersion: found.row.credentialVersion, cred: found.credential })
}

/** Checks the cluster can serve the relay and writes what it needs, then turns it on. */
export async function enableRelay(tenantId: string, clusterId: string): Promise<{ ok: true } | { ok: false; error: EnableError }> {
  const input = await clusterInput(tenantId, clusterId)
  if (!input) return { ok: false, error: 'not_found' }
  const may = await canImpersonate(input)
  if (!may.ok) return { ok: false, error: may.errorCode === 'forbidden' ? 'impersonate_forbidden' : 'unreachable' }
  if (!may.value) return { ok: false, error: 'impersonate_forbidden' }
  const bound = await ensureClusterBindings(input)
  if (!bound.ok) return { ok: false, error: bound.errorCode === 'forbidden' ? 'impersonate_forbidden' : 'unreachable' }
  forgetClusterBindings(clusterId)
  await prisma.kubernetesCluster.updateMany({ where: { id: clusterId, tenantId }, data: { relayEnabled: true } })
  return { ok: true }
}

/**
 * Turns the relay off first (the next call is refused), then takes every
 * token back and deletes the bindings. `bindingsRemoved` is null when the
 * cluster could not be told: they give nothing while the relay is off.
 */
export async function disableRelay(tenantId: string, clusterId: string): Promise<{ revoked: number; bindingsRemoved: number | null }> {
  await prisma.kubernetesCluster.updateMany({ where: { id: clusterId, tenantId }, data: { relayEnabled: false } })
  const { revoked } = await revokeRelayTokens({ clusterId }, 'kubectl relay turned off')
  forgetClusterBindings(clusterId)
  if (await relayStillOnElsewhere(clusterId)) return { revoked, bindingsRemoved: 0 }
  const input = await clusterInput(tenantId, clusterId)
  const removed = input ? await removeRelayBindings(input) : null
  return { revoked, bindingsRemoved: removed?.ok ? (removed.value ?? 0) : null }
}

/**
 * Whether another registration of the same cluster (its UID, or else its API
 * server) has the relay on: the bindings carry fixed names and serve every
 * registration, so they stay while one still uses them.
 */
async function relayStillOnElsewhere(clusterId: string): Promise<boolean> {
  const me = await prisma.kubernetesCluster.findUnique({ where: { id: clusterId }, select: { clusterUid: true, apiServerUrl: true } })
  if (!me) return false
  const same = me.clusterUid ? [{ clusterUid: me.clusterUid }, { apiServerUrl: me.apiServerUrl }] : [{ apiServerUrl: me.apiServerUrl }]
  return (await prisma.kubernetesCluster.count({ where: { id: { not: clusterId }, relayEnabled: true, OR: same } })) > 0
}

/** What a removed cluster keeps of the relay when it could not be told: the bindings, and the command that deletes them. */
export const RELAY_BINDINGS_LEFT = {
  items: ['relay_bindings'],
  commands: [],
  clusterCommands: [`kubectl delete clusterrolebinding,rolebinding --all-namespaces -l ${RELAY_LABEL}=true`],
}

/**
 * The cluster leaves ProxCenter and keeps running: the bindings the relay
 * wrote there (the cluster-wide ones and the projects' namespaces) would
 * otherwise outlive it. Nothing is left when they are deleted, or when
 * another registration of the cluster still uses them.
 */
export async function removeBindingsOfLeavingCluster(tenantId: string, clusterId: string): Promise<typeof RELAY_BINDINGS_LEFT | null> {
  forgetClusterBindings(clusterId)
  if (await relayStillOnElsewhere(clusterId)) return null
  const input = await clusterInput(tenantId, clusterId)
  if (!input) return null
  const removed = await removeRelayBindings(input)
  return removed.ok ? null : RELAY_BINDINGS_LEFT
}
