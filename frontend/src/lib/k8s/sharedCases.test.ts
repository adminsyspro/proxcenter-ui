// The detection rules exist twice: here, and in the orchestrator's periodic
// sweep (Go, internal/k8sfleet). Both replay these two case files, kept
// byte-identical in both repositories, so the two never drift apart.
import { describe, expect, it } from 'vitest'
import projectionCases from './__fixtures__/k8s-projection-cases.json'
import issueCases from './__fixtures__/k8s-issue-cases.json'
import { projectDaemonSet, projectDeployment, projectJob, projectNode, projectPod, projectPvc, projectStatefulSet } from './server/resources'
import { detectIssues, type IssueInput } from './issues'
import type { ResourceListItem } from './types'

/** The summary keys the rules read; only these are compared. */
const RULE_KEYS = ['phase', 'ready', 'restarts', 'reason', 'status', 'pressure', 'unschedulable']

const PROJECT: Record<string, (o: unknown) => ResourceListItem> = {
  pod: projectPod, node: projectNode, deployment: projectDeployment, statefulset: projectStatefulSet,
  daemonset: projectDaemonSet, job: projectJob, pvc: projectPvc,
}

const ruleKeys = (summary: Record<string, string>) =>
  Object.fromEntries(Object.entries(summary).filter(([k]) => RULE_KEYS.includes(k)))

describe('shared projection cases', () => {
  it.each(projectionCases.map(c => [c.name, c] as const))('%s', (_name, c) => {
    expect(ruleKeys(PROJECT[c.kind](c.object).summary)).toEqual(c.summary)
  })
})

type CaseItem = { kind: string; name: string; namespace?: string; summary: Record<string, string> }
const toItem = (i: CaseItem): ResourceListItem => ({ kind: i.kind, name: i.name, namespace: i.namespace, uid: '', createdAt: '', summary: i.summary })

describe('shared issue cases', () => {
  it.each(issueCases.map(c => [c.name, c] as const))('%s', (_name, c) => {
    const input = Object.fromEntries(Object.entries(c.input).map(([k, v]) => [k, (v as CaseItem[]).map(toItem)])) as IssueInput
    const got = detectIssues(input).map(i => ({
      severity: i.severity, reason: i.reason, kind: i.kind, name: i.item.name,
      ...(i.item.namespace ? { namespace: i.item.namespace } : {}),
      ...(i.detail !== undefined ? { detail: i.detail } : {}),
    }))
    expect(got).toEqual(c.issues)
  })
})
