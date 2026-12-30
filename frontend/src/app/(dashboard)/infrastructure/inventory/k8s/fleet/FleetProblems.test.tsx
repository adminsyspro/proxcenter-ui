import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, within } from '@/__tests__/setup/renderWithProviders'
import type { FleetClusterSummary, FleetProblem } from '@/lib/k8s/fleet'
import { FleetProblems } from './FleetProblems'

afterEach(cleanup)

const p = (over: Partial<FleetProblem>): FleetProblem => ({
  clusterId: 'c1', clusterName: 'lab', key: 'k', kind: 'deployment', namespace: 'shop', name: 'web', reason: 'workloadDown', reasons: ['workloadDown'],
  detail: '0/3', severity: 'critical', pods: 0, firstSeen: new Date(Date.now() - 3600_000).toISOString(), lastSeen: new Date().toISOString(), alerted: true, ...over,
})
const sum = (over: Partial<FleetClusterSummary>): FleetClusterSummary => ({ clusterId: 'c1', clusterName: 'lab', critical: 0, warning: 0, sweptAt: new Date().toISOString(), ok: true, truncated: [], ...over })

const PROBLEMS = [
  p({ key: 'a', reasons: ['crashLoop', 'workloadDown'], pods: 3 }),
  p({ key: 'b', clusterId: 'c2', clusterName: 'ui', kind: 'pvc', name: 'data', reason: 'pvcPending', reasons: ['pvcPending'], detail: undefined, severity: 'warning' }),
  p({ key: 'c', kind: 'cert', namespace: undefined, name: 'client', reason: 'certExpiring', reasons: ['certExpiring'], detail: '5' }),
]

describe('FleetProblems', () => {
  it('lists every problem with its cluster, object, reasons and pods, and opens one', () => {
    const onOpen = vi.fn()
    renderWithProviders(<FleetProblems problems={PROBLEMS} summary={[sum({}), sum({ clusterId: 'c2', clusterName: 'ui' })]} error={false} onOpen={onOpen} />)
    const row = screen.getByRole('button', { name: /web/ })
    expect(within(row).getByText('No replica ready (0/3)')).toBeTruthy()
    expect(within(row).getByText('CrashLoopBackOff')).toBeTruthy()
    expect(within(row).getByText('3 pods')).toBeTruthy()
    expect(within(row).getByText('lab')).toBeTruthy()
    expect(screen.getByText('Certificate expires in 5 days')).toBeTruthy()
    fireEvent.click(row)
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ key: 'a' }))
  })

  it('filters by severity and by cluster', () => {
    renderWithProviders(<FleetProblems problems={PROBLEMS} summary={[sum({})]} error={false} onOpen={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Warning' }))
    expect(screen.queryByRole('button', { name: /web/ })).toBeNull()
    expect(screen.getByRole('button', { name: /data/ })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Cluster' }))
    fireEvent.click(screen.getByRole('option', { name: 'ui' }))
    expect(screen.queryByRole('button', { name: /web/ })).toBeNull()
  })

  it('says when a cluster sweep failed or read incomplete data', () => {
    renderWithProviders(<FleetProblems problems={[]} summary={[sum({ ok: false, error: 'dial tcp: refused' }), sum({ clusterId: 'c2', clusterName: 'ui', truncated: ['pod'] })]} error={false} onOpen={vi.fn()} />)
    expect(screen.getByText(/lab: last sweep failed/)).toBeTruthy()
    expect(screen.getByText(/ui: incomplete data \(pod\)/)).toBeTruthy()
    expect(screen.getByText('No problem on any cluster.')).toBeTruthy()
  })

  it('draws grey rows while loading, and says when the orchestrator cannot be read', () => {
    const { container } = renderWithProviders(<FleetProblems problems={null} summary={null} error={false} onOpen={vi.fn()} />)
    expect(container.querySelectorAll('.MuiSkeleton-root').length).toBeGreaterThan(0)
    cleanup()
    renderWithProviders(<FleetProblems problems={null} summary={null} error onOpen={vi.fn()} />)
    expect(screen.getByText('The orchestrator cannot be reached.')).toBeTruthy()
  })

  it('pages the list by 25', () => {
    const many = Array.from({ length: 30 }, (_, i) => p({ key: `k${i}`, name: `w${String(i).padStart(2, '0')}` }))
    renderWithProviders(<FleetProblems problems={many} summary={[sum({})]} error={false} onOpen={vi.fn()} />)
    expect(screen.getAllByRole('button', { name: /^w\d\d/ })).toHaveLength(25)
  })
})
