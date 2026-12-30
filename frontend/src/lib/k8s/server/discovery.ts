// The API groups a cluster serves, by group name with their preferred
// version: one GET /apis, cached a few minutes per cluster credential
// (installing Argo CD, Flux or Trivy Operator is rare). The GitOps view
// and the integrations of the explorer read it to know what is installed.

import type { ApisApi } from '@kubernetes/client-node'
import type { BuildKubeClientInput } from './client'

const DISCOVERY_TTL_MS = 5 * 60_000
const PER_CALL_TIMEOUT_MS = 10_000

const discovered = new Map<string, { versions: Map<string, string>; expiresAt: number }>()

export function clearDiscoveryCache(): void {
  discovered.clear()
}

function withDeadline<T>(p: Promise<T>, ms = PER_CALL_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`k8s call exceeded ${ms}ms deadline`)), ms)
    void p.then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

/** Preferred version of each API group the cluster serves. Throws the API error. */
export async function groupVersions(input: BuildKubeClientInput, apis: ApisApi): Promise<Map<string, string>> {
  const key = `${input.clusterId}:${input.credentialVersion}`
  const hit = discovered.get(key)
  if (hit && hit.expiresAt > Date.now()) return hit.versions
  const list: any = await withDeadline(apis.getAPIVersions())
  const versions = new Map<string, string>()
  for (const g of list?.groups ?? []) {
    const v = g?.preferredVersion?.version ?? g?.versions?.[0]?.version
    if (typeof g?.name === 'string' && typeof v === 'string') versions.set(g.name, v)
  }
  discovered.set(key, { versions, expiresAt: Date.now() + DISCOVERY_TTL_MS })
  return versions
}
