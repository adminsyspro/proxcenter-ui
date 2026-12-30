import { listClusters, getClusterWithCredential } from '../repository'
import { credToInput } from '../orchestrator'
import { listManagedPullSecrets, type ManagedPullSecret } from '../server/registryOps'
import { DOCKER_HUB } from './imageRef'
import { DOCKER_HUB_AUTH_KEY } from './pullSecret'
import type { RegistryConn } from './types'
import type { ClusterScan } from './usage'

// The image pull secrets ProxCenter wrote for one registry, across the
// tenant's clusters: read when the registry is opened, three clusters at a
// time, never kept. A secret's content is compared on the server with the
// registry's credentials; only the verdict is served.

const CLUSTER_CONCURRENCY = 3

export interface PullSecretRow {
  clusterId: string
  clusterName: string
  namespace: string
  name: string
  serviceAccounts: string[]
  createdAt: string | null
  /** The secret holds the registry's current user and secret; false once either changed. */
  current: boolean
}

/** A secret of the registry: its id when the secret carries one, else its name (secrets written before the id). */
export function belongsTo(secret: Pick<ManagedPullSecret, 'registryId' | 'registryName'>, registry: { id: string; name: string }): boolean {
  if (secret.registryId) return secret.registryId === registry.id
  return secret.registryName === registry.name
}

/** Whether the .dockerconfigjson grants the registry's current credentials for its host. */
export function holdsCurrentCredentials(dockerConfigJson: string, conn: Pick<RegistryConn, 'registryHost' | 'username' | 'secret'>): boolean {
  if (!conn.username || !conn.secret) return false
  let auths: Record<string, { username?: string; password?: string; auth?: string }> | undefined
  try {
    auths = JSON.parse(dockerConfigJson)?.auths
  } catch {
    return false
  }
  const entry = auths?.[conn.registryHost === DOCKER_HUB ? DOCKER_HUB_AUTH_KEY : conn.registryHost]
  if (!entry) return false
  if (entry.username !== undefined || entry.password !== undefined) return entry.username === conn.username && entry.password === conn.secret
  return entry.auth === Buffer.from(`${conn.username}:${conn.secret}`, 'utf8').toString('base64')
}

async function scanCluster(tenantId: string, cluster: { id: string; name: string }, registry: { id: string; name: string }, conn: RegistryConn): Promise<{ scan: ClusterScan; rows: PullSecretRow[] }> {
  const base = { clusterId: cluster.id, clusterName: cluster.name }
  const found = await getClusterWithCredential(tenantId, cluster.id)
  if (!found) return { scan: { ...base, ok: false, truncated: false, error: 'not_found' }, rows: [] }
  const r = await listManagedPullSecrets(credToInput({ clusterId: cluster.id, credentialVersion: found.row.credentialVersion, cred: found.credential }))
  if (!r.ok || !r.value) return { scan: { ...base, ok: false, truncated: false, error: r.errorCode ?? 'unreachable' }, rows: [] }
  const rows = r.value.secrets.filter(s => belongsTo(s, registry)).map(s => ({
    ...base,
    namespace: s.namespace,
    name: s.name,
    serviceAccounts: s.serviceAccounts,
    createdAt: s.createdAt,
    current: holdsCurrentCredentials(s.dockerConfigJson, conn),
  }))
  return { scan: { ...base, ok: true, truncated: r.value.truncated }, rows }
}

/** The registry's pull secrets, by cluster then namespace then name, and how each cluster was read. */
export async function pullSecretsOfRegistry(
  tenantId: string, registry: { id: string; name: string }, conn: RegistryConn,
  /** The clusters the caller may view: the registry is the tenant's, a caller's rights may stop at one cluster. */
  mayRead: (clusterId: string) => boolean = () => true,
): Promise<{ items: PullSecretRow[]; clusters: ClusterScan[] }> {
  const clusters: { id: string; name: string }[] = (await listClusters(tenantId)).filter((c: { id: string }) => mayRead(c.id))
  const results: { scan: ClusterScan; rows: PullSecretRow[] }[] = []
  for (let i = 0; i < clusters.length; i += CLUSTER_CONCURRENCY) {
    results.push(...(await Promise.all(clusters.slice(i, i + CLUSTER_CONCURRENCY).map(c => scanCluster(tenantId, c, registry, conn)))))
  }
  const items = results.flatMap(r => r.rows)
  items.sort((a, b) => a.clusterName.localeCompare(b.clusterName) || a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name))
  return { items, clusters: results.map(r => r.scan) }
}
