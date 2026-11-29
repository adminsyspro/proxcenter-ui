// What the explorer can show beyond Kubernetes itself, detected from the API
// groups the cluster serves (one cached discovery call, see ./discovery).
// An integration appears only when its component is installed.

import { ApisApi } from '@kubernetes/client-node'
import type { K8sErrorCode } from './errors'
import { classifyK8sError } from './errors'
import { buildKubeClient, type BuildKubeClientInput } from './client'
import { groupVersions } from './discovery'

/** The API group each integration's custom resources live in. */
export const INTEGRATION_GROUPS = {
  trivy: 'aquasecurity.github.io',
} as const

export type Integration = keyof typeof INTEGRATION_GROUPS
export type Integrations = Record<Integration, boolean>

export async function detectIntegrations(input: BuildKubeClientInput): Promise<{ ok: boolean; errorCode?: K8sErrorCode; value?: Integrations }> {
  const built = buildKubeClient(input)
  if (!built.ok || !built.makeApiClient) return { ok: false, errorCode: 'config' }
  try {
    const versions = await groupVersions(input, built.makeApiClient(ApisApi))
    const value = Object.fromEntries(
      (Object.keys(INTEGRATION_GROUPS) as Integration[]).map(k => [k, versions.has(INTEGRATION_GROUPS[k])]),
    ) as Integrations
    return { ok: true, value }
  } catch (e) {
    return { ok: false, errorCode: classifyK8sError(e) }
  }
}
