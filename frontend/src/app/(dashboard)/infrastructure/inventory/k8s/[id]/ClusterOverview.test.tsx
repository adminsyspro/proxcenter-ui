import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, within } from '@/__tests__/setup/renderWithProviders'
import type { ResourceListItem } from '@/lib/k8s/types'
import { ClusterOverview } from './ClusterOverview'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const item = (kind: string, name: string, summary: Record<string, string>, namespace?: string): ResourceListItem =>
  ({ kind, name, namespace, uid: `${kind}/${namespace}/${name}`, createdAt: '', summary })

function stub(pods: ResourceListItem[], failing: string[] = []) {
  const lists: Record<string, ResourceListItem[]> = {
    node: [item('node', 'cp-1', { ready: 'True', version: 'v1.37.2+k3s1', unschedulable: 'false' })],
    pod: pods,
    deployment: [item('deployment', 'web', { ready: '1/1' }, 'shop')],
  }
  const fetchMock = vi.fn(async (url: string) => {
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body })
    const kind = /kind=(\w+)/.exec(url)?.[1]
    if (kind && failing.includes(kind)) return { ok: false, status: 502, json: async () => ({ error: 'unreachable' }) }
    if (kind) return json({ items: lists[kind] ?? [], truncated: false })
    if (url.endsWith('/events')) return json({ items: [] })
    if (url.endsWith('/metrics')) return json({ nodes: [{ name: 'cp-1', cpuUsedMilli: 100, cpuAllocMilli: 1000, memUsedBytes: 1, memAllocBytes: 4 }], totalNodes: 1, reportingNodes: 1 })
    if (url.endsWith('/certificates')) return json({ certificates: [] })
    if (url.endsWith('/node-vms')) return json({ nodes: [{ node: 'cp-1', link: 'none', reason: 'no_match' }] })
    return { ok: false, status: 404, json: async () => ({}) }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('ClusterOverview', () => {
  it('stacks the problems, the KPI cards, the cluster status, the Proxmox history and the lists', async () => {
    stub([item('pod', 'web-1', { phase: 'Running', ready: '1/1', restarts: '3' }, 'shop')])
    renderWithProviders(<ClusterOverview clusterId="c1" />)
    expect(await within(screen.getByRole('group', { name: 'Nodes' })).findByText('1 / 1')).toBeTruthy()
    expect(within(screen.getByRole('group', { name: 'CPU' })).getByText('10%')).toBeTruthy()
    expect(screen.getByText('Cluster status')).toBeTruthy()
    expect(await screen.findByText('No node of this cluster is a known Proxmox VM.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'web-1, 3 restarts' })).toBeTruthy()
    expect(screen.getByText('No warning events')).toBeTruthy()
  })

  it('opens a pod from its cell, and the pods of a namespace once they are grouped', async () => {
    stub(Array.from({ length: 151 }, (_, i) => item('pod', `p${i}`, { phase: 'Running', ready: '1/1', restarts: '0' }, 'shop')))
    const onOpenResource = vi.fn()
    const onOpenNamespacePods = vi.fn()
    renderWithProviders(<ClusterOverview clusterId="c1" onOpenResource={onOpenResource} onOpenNamespacePods={onOpenNamespacePods} />)
    fireEvent.click(await screen.findByRole('button', { name: /^shop, 151 pods/ }))
    expect(onOpenNamespacePods).toHaveBeenCalledWith('shop')
    fireEvent.click(screen.getByRole('button', { name: /^cp-1, Healthy/ }))
    expect(onOpenResource).toHaveBeenCalledWith('node', expect.objectContaining({ name: 'cp-1' }))
  })

  it('shows dashes, not zeros, when the cluster does not answer', async () => {
    stub([], ['node', 'pod', 'deployment', 'statefulset', 'daemonset'])
    renderWithProviders(<ClusterOverview clusterId="c1" />)
    expect(await within(screen.getByRole('group', { name: 'Pods' })).findByText('Not read')).toBeTruthy()
    expect(within(screen.getByRole('group', { name: 'Nodes' })).getByText('-')).toBeTruthy()
    expect(screen.queryByText('All running')).toBeNull()
  })
})
