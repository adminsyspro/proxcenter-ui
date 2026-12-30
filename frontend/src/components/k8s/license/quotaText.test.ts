import { describe, expect, it } from 'vitest'
import { createTranslator } from 'next-intl'
import enMessages from '@/messages/en.json'
import { nodeQuotaErrorText, precheckRefusal, quotaRefusalText } from './quotaText'

const t = createTranslator({ locale: 'en', messages: enMessages as any })

describe('nodeQuotaErrorText', () => {
  it('words a quota refusal with its figures', () => {
    expect(nodeQuotaErrorText(t, { error: 'K8S_NODE_QUOTA', licensed: 10, used: 9, requested: 3 }))
      .toBe('Refused: 3 more Kubernetes nodes would bring the installation to 12 for 10 licensed (9 in use). Raise the quantity of the ProxCenter Kubernetes add-on to add them.')
    expect(nodeQuotaErrorText(t, { error: 'K8S_NODE_QUOTA', licensed: 5, used: 5, requested: 1 }))
      .toBe('Refused: 1 more Kubernetes node would bring the installation to 6 for 5 licensed (5 in use). Raise the quantity of the ProxCenter Kubernetes add-on to add them.')
  })
  it('words a count that cannot be read', () => {
    expect(nodeQuotaErrorText(t, { error: 'k8s_node_count_unavailable' }))
      .toBe('The Kubernetes nodes in use cannot be counted right now, so nothing was added. Try again in a moment.')
  })
  it('words a cluster whose nodes cannot be counted', () => {
    expect(nodeQuotaErrorText(t, { error: 'k8s_nodes_uncountable' }))
      .toBe('The nodes of this cluster cannot be counted: it does not answer, or its credentials may not list the nodes. The Kubernetes add-on is licensed per node, so it cannot be added. Check its address, or use credentials that can list the nodes.')
  })
  it('words a cluster that did not answer, and a run whose nodes cannot be read', () => {
    expect(nodeQuotaErrorText(t, { error: 'k8s_cluster_unreachable' }))
      .toBe('The cluster did not answer, so its nodes cannot be counted for the Kubernetes add-on. Retry when it is reachable.')
    expect(nodeQuotaErrorText(t, { error: 'k8s_run_nodes_unknown' }))
      .toBe('The nodes of this deployment cannot be read from its run, so the cluster is not registered yet: the Kubernetes add-on counts them. Try the registration again in a moment.')
  })
  it('words a kubeconfig that may not read the node list', () => {
    expect(nodeQuotaErrorText(t, { error: 'k8s_nodes_forbidden' })).toMatch(/^ProxCenter cannot read the node list of this cluster with this kubeconfig\./)
  })
  it('words a refusal without its figures (a tenant caller)', () => {
    expect(nodeQuotaErrorText(t, { error: 'K8S_NODE_QUOTA' }))
      .toBe('Refused: the Kubernetes node license has no room for these nodes. Ask your ProxCenter administrator to raise the quantity of the ProxCenter Kubernetes add-on.')
  })
  it('is null for any other answer', () => {
    expect(nodeQuotaErrorText(t, { error: 'connection_busy' })).toBeNull()
    expect(nodeQuotaErrorText(t, null)).toBeNull()
  })
})

describe('precheckRefusal', () => {
  it('refuses before the call when the known figures leave no room', () => {
    expect(precheckRefusal({ licensed: 10, used: 8 }, 3)).toEqual({ licensed: 10, used: 8, requested: 3 })
    expect(precheckRefusal({ licensed: 10, used: 8 }, 2)).toBeNull()
  })
  it('lets the call decide while the figures are unknown', () => {
    expect(precheckRefusal(null, 50)).toBeNull()
  })
  it('without figures, refuses an addition when the licence is said full', () => {
    expect(precheckRefusal(null, 1, true)).toEqual({ full: true })
    expect(precheckRefusal(null, 0, true)).toBeNull()
    expect(precheckRefusal(null, 1, false)).toBeNull()
  })
  it('words both kinds of refusal', () => {
    expect(quotaRefusalText(t, { full: true })).toBe('Refused: the Kubernetes node license has no room for these nodes. Ask your ProxCenter administrator to raise the quantity of the ProxCenter Kubernetes add-on.')
    expect(quotaRefusalText(t, { licensed: 10, used: 9, requested: 2 })).toMatch(/^Refused: 2 more Kubernetes nodes/)
  })
})
