import useSWR from 'swr'

import type { FrameworkAssessment } from '@/lib/compliance/frameworkAssessment'
import type { NodeBreakdown } from '@/lib/compliance/nodeBreakdown'

import { COMPLIANCE_SWR_OPTIONS } from './useHardeningChecks'

interface FrameworksResponse {
  assessments: FrameworkAssessment[]
  nodes: NodeBreakdown[]
}

const fetcher = async (url: string): Promise<FrameworksResponse> => {
  const res = await fetch(url)
  if (!res.ok) throw new Error(`API error: ${res.status}`)
  const json = await res.json()
  return { assessments: json.data ?? [], nodes: json.nodes ?? [] }
}

/**
 * Fetches framework assessments (one per framework the target is assessed
 * against) and, for a Proxmox connection, per-node check breakdowns. A
 * Kubernetes cluster has no nodes part. Empty arrays while loading or
 * without a target.
 */
export function useFrameworkAssessments(targetId: string | null, kind: 'pve' | 'k8s' = 'pve') {
  const url = kind === 'k8s'
    ? `/api/v1/compliance/kubernetes/${encodeURIComponent(targetId ?? '')}/frameworks`
    : `/api/v1/compliance/frameworks?connectionId=${encodeURIComponent(targetId ?? '')}`
  const { data, error, isLoading } = useSWR(targetId ? url : null, fetcher, COMPLIANCE_SWR_OPTIONS)
  return { assessments: data?.assessments ?? [], nodes: data?.nodes ?? [], isLoading, error }
}
