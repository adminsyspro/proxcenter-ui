export const FRAMEWORK_IDS = ['nist-800-53-r5', 'nist-800-171-r3', 'cmmc-l2', 'iso-27001-2022', 'cis-controls-v8-1'] as const
export type FrameworkId = (typeof FRAMEWORK_IDS)[number]

export interface FrameworkControl {
  id: string
  title: string
  family: string
}

/** A framework only Kubernetes clusters are assessed against (the Kubernetes audit). */
export const K8S_FRAMEWORK_ID = 'cis-kubernetes' as const
export type FrameworkRef = FrameworkId | typeof K8S_FRAMEWORK_ID

export interface FrameworkDef<Id extends FrameworkRef = FrameworkId> {
  id: Id
  name: string
  version: string
  sourceUrl: string
  baselineLabel?: string
  provenanceNote?: string
  controls: FrameworkControl[]
}

export interface CrosswalkMapping {
  controlIds: string[]
  rationale: string
}

export type Crosswalk = Record<string, CrosswalkMapping>
