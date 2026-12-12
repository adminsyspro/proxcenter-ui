import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { fireEvent, renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import type { ResourceListItem } from '@/lib/k8s/types'

import { ResourceTable } from './ResourceTable'

afterEach(cleanup)

const pods = (n: number): ResourceListItem[] => Array.from({ length: n }, (_, i) => ({
  kind: 'Pod', namespace: 'default', name: `pod-${String(i + 1).padStart(3, '0')}`, uid: `u${i}`, createdAt: '2026-11-28T10:00:00Z', summary: {},
}))

const shown = () => screen.queryAllByText(/^pod-\d{3}$/).map(e => e.textContent)

describe('ResourceTable', () => {
  const kind = kindByApiKind('pod')!

  it('shows 25 rows a page past 25, with a pager', () => {
    renderWithProviders(<ResourceTable kind={kind} items={pods(60)} onRowClick={vi.fn()} />)
    expect(shown()).toHaveLength(25)
    expect(shown()[0]).toBe('pod-001')
    expect(screen.getByText('Rows per page')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /next page/i }))
    expect(shown()[0]).toBe('pod-026')
    fireEvent.click(screen.getByRole('button', { name: /next page/i }))
    expect(shown()).toHaveLength(10)
  })

  it('goes back to the first page when the search changes, and shows no pager for a short list', () => {
    renderWithProviders(<ResourceTable kind={kind} items={pods(60)} onRowClick={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /next page/i }))
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'pod-05' } })
    expect(shown()).toEqual(['pod-050', 'pod-051', 'pod-052', 'pod-053', 'pod-054', 'pod-055', 'pod-056', 'pod-057', 'pod-058', 'pod-059'])
    expect(screen.queryByText('Rows per page')).toBeNull()
    cleanup()

    renderWithProviders(<ResourceTable kind={kind} items={pods(25)} onRowClick={vi.fn()} />)
    expect(shown()).toHaveLength(25)
    expect(screen.queryByText('Rows per page')).toBeNull()
  })

  it('keeps the last page that still exists when the list shrinks', () => {
    const { rerender } = renderWithProviders(<ResourceTable kind={kind} items={pods(60)} onRowClick={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: /next page/i }))
    fireEvent.click(screen.getByRole('button', { name: /next page/i }))
    rerender(<ResourceTable kind={kind} items={pods(30)} onRowClick={vi.fn()} />)
    expect(shown()[0]).toBe('pod-026')
  })
})

describe('progressColor', () => {
  it('uses the quota thresholds of a column that sets them, like the quota bars', async () => {
    const { progressColor } = await import('./ResourceTable')
    const { kindByApiKind } = await import('@/lib/k8s/resourceKinds')
    const quota = kindByApiKind('namespace')!.columns.find(c => c.key === 'quotaCpu')!
    for (const key of ['quotaCpu', 'quotaMemory', 'quotaPods']) {
      expect(kindByApiKind('namespace')!.columns.find(c => c.key === key)!.thresholds).toEqual({ warn: 80, crit: 100 })
    }
    expect(kindByApiKind('resourcequota')!.columns.find(c => c.key === 'topRatio')!.thresholds).toEqual({ warn: 80, crit: 100 })
    expect(progressColor(75, quota.thresholds)).toBe(progressColor(10, quota.thresholds))
    expect(progressColor(85, quota.thresholds)).not.toBe(progressColor(75, quota.thresholds))
    expect(progressColor(100, quota.thresholds)).not.toBe(progressColor(85, quota.thresholds))
    expect(progressColor(75)).not.toBe(progressColor(10))
  })
})

describe('ResourceTable usage gauges', () => {
  const kind = kindByApiKind('node')!
  const node = (name: string, summary: Record<string, string>): ResourceListItem => ({
    kind: 'Node', name, uid: name, createdAt: '2026-11-28T10:00:00Z', summary,
  })

  // A node that just joined has no metrics yet: its row keeps the same
  // gauges as the others, empty, rather than a bare "n/a".
  it('keeps an empty gauge with n/a for a node without metrics yet', () => {
    renderWithProviders(<ResourceTable kind={kind} items={[
      node('cp-1', { cpuPct: '24', memPct: '66' }),
      node('worker-1', {}),
    ]} onRowClick={vi.fn()} />)
    const gauges = screen.getAllByRole('progressbar')
    expect(gauges).toHaveLength(4)
    expect(gauges.map(g => g.getAttribute('aria-valuenow'))).toEqual(['24', '66', null, null])
    expect(gauges.filter(g => g.getAttribute('aria-valuetext') === 'n/a')).toHaveLength(2)
    expect(screen.getAllByText('n/a')).toHaveLength(2)
  })
})

describe('ResourceTable waiting node', () => {
  const kind = kindByApiKind('node')!
  const waiting: ResourceListItem = {
    kind: 'Node', name: 'dev-worker-2', uid: 'pending:dev-worker-2', createdAt: '', pending: true,
    summary: { ready: '', roles: 'worker', internalIP: '10.0.0.6', pods: '', version: '', cpuSize: '', memSize: '', cpuPct: '', memPct: '' },
  }

  // A worker being added shows at once, waiting, until Kubernetes lists it.
  it('shows a worker being added with a loader, its address, and no action', () => {
    const onRowClick = vi.fn()
    const onRemoveNode = vi.fn()
    renderWithProviders(<ResourceTable kind={kind} items={[waiting]} onRowClick={onRowClick} canManage
      drainStates={{}} onCordonToggle={vi.fn()} onDrain={vi.fn()} removableNodes={new Set(['dev-worker-2'])} onRemoveNode={onRemoveNode} />)
    expect(screen.getByText('dev-worker-2')).toBeTruthy()
    expect(screen.getByText('10.0.0.6')).toBeTruthy()
    expect(screen.getByText('Joining the cluster…')).toBeTruthy()
    expect(screen.getByTestId('node-joining')).toBeTruthy()
    expect(screen.queryAllByRole('button').filter(b => b.closest('tbody'))).toHaveLength(0)
    fireEvent.click(screen.getByText('dev-worker-2'))
    expect(onRowClick).not.toHaveBeenCalled()
  })
})


describe('ResourceTable drained node', () => {
  const kind = kindByApiKind('node')!
  const node = (uid: string): ResourceListItem => ({
    kind: 'Node', name: 'dev-worker-1', uid, createdAt: '2026-12-05T10:00:00Z',
    summary: { ready: 'True', roles: 'worker', internalIP: '10.0.0.5', pods: '2', version: 'v1.37.2', cpuSize: '2', memSize: '3.8 GB', cpuPct: '1', memPct: '8' },
  })
  const drained = { 'dev-worker-1': { phase: 'done' as const, uid: 'old-uid' } }
  const DRAINED = 'Node drained. All evictable pods are gone.'

  // A worker removed after its drain, then added again under the same name.
  it('does not show a new node as drained when the drained one had its name', () => {
    renderWithProviders(<ResourceTable kind={kind} items={[node('new-uid')]} onRowClick={vi.fn()} canManage
      drainStates={drained} onCordonToggle={vi.fn()} onDrain={vi.fn()} />)
    expect(screen.queryByLabelText(DRAINED)).toBeNull()
    cleanup()
    renderWithProviders(<ResourceTable kind={kind} items={[node('old-uid')]} onRowClick={vi.fn()} canManage
      drainStates={drained} onCordonToggle={vi.fn()} onDrain={vi.fn()} />)
    expect(screen.getByLabelText(DRAINED)).toBeTruthy()
  })

  it('gives CPU, memory and pods quotas their own column, with used / hard, None without', () => {
    const ns = (name: string, summary: Record<string, string>): ResourceListItem => ({ kind: 'Namespace', namespace: '', name, uid: name, createdAt: '2026-12-01T10:00:00Z', summary: { phase: 'Active', ...summary } })
    renderWithProviders(<ResourceTable kind={kindByApiKind('namespace')!} items={[
      ns('demo-statut', { quotaCpu: '25', quotaCpuText: '1/4', quotaMemory: '25', quotaMemoryText: '2048Mi/8192Mi', quotaPods: '0', quotaPodsText: '0/50' }),
      ns('default', { quotaCpu: 'none', quotaMemory: 'none', quotaPods: 'none' }),
    ]} onRowClick={vi.fn()} />)
    expect(screen.getAllByRole('columnheader').map(h => h.textContent)).toEqual(expect.arrayContaining(['CPU quota', 'Memory quota', 'Pods quota']))
    const cells = screen.getAllByTestId('quota-cell').map(c => c.textContent)
    expect(cells).toEqual(['25%1 / 4', '25%2 GB / 8 GB', '0%0 / 50'])
    expect(screen.getAllByText('None')).toHaveLength(3)
  })


  it('opens the row from its cells, never from a disabled action under its tooltip', () => {
    const podKind = kindByApiKind('pod')!
    const onRowClick = vi.fn()
    const onPodAccess = vi.fn()
    const pod: ResourceListItem = { kind: 'Pod', namespace: 'default', name: 'distroless-1', uid: 'd1', createdAt: '2026-11-28T10:00:00Z', summary: { phase: 'Running', containers: 'app' } }
    renderWithProviders(<ResourceTable kind={podKind} items={[pod]} onRowClick={onRowClick} onPodAccess={onPodAccess} podShells={{ 'default/distroless-1/app': 'none' }} />)
    const terminal = screen.getAllByRole('button').find(b => b.closest('tbody') && b.hasAttribute('disabled'))!
    fireEvent.click(terminal.parentElement!)
    expect(onRowClick).not.toHaveBeenCalled()
    expect(onPodAccess).not.toHaveBeenCalled()
    fireEvent.click(screen.getByText('distroless-1'))
    expect(onRowClick).toHaveBeenCalledTimes(1)
  })
})
