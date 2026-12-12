import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, within } from '@/__tests__/setup/renderWithProviders'
import type { EventItem, ResourceListItem } from '@/lib/k8s/types'
import { OverviewKpis } from './OverviewKpis'
import { RestartsList } from './RestartsList'
import { WarningsList } from './WarningsList'
import { IssuesPanel } from '../IssuesPanel'

afterEach(cleanup)

const skeletons = (el: HTMLElement) => el.querySelectorAll('.MuiSkeleton-root').length

const pod = (name: string, restarts: number): ResourceListItem =>
  ({ kind: 'pod', name, namespace: 'shop', uid: name, createdAt: '', summary: { phase: 'Running', ready: '1/1', restarts: String(restarts) } })

describe('OverviewKpis', () => {
  const kpis = {
    nodes: { ready: 2, total: 3, version: 'v1.37.2+k3s1' },
    pods: { running: 6, total: 9, pending: 2, failed: 1, succeeded: 0 },
    workloads: { ready: 65, total: 67 },
    cpu: { pct: 7, usedMilli: 278, allocMilli: 4000 },
    memory: { pct: 77, usedBytes: 3.6 * 1024 ** 3, allocBytes: 4.8 * 1024 ** 3 },
  }

  it('shows five cards with their value and a line of detail', () => {
    renderWithProviders(<OverviewKpis kpis={kpis} />)
    const card = (name: string) => screen.getByRole('group', { name })
    expect(within(card('Nodes')).getByText('2 / 3')).toBeTruthy()
    expect(within(card('Nodes')).getByText('Ready · v1.37.2+k3s1')).toBeTruthy()
    expect(within(card('Pods')).getByText('2 pending · 1 failed')).toBeTruthy()
    expect(within(card('Workloads')).getByText('2 not fully ready')).toBeTruthy()
    expect(within(card('Workloads')).getByText('65 / 67')).toBeTruthy()
    expect(within(card('CPU')).getByText('7%')).toBeTruthy()
    expect(within(card('CPU')).getByText('278m / 4.0 cores')).toBeTruthy()
    expect(within(card('Memory')).getByText('3.6 GiB / 4.8 GiB')).toBeTruthy()
  })

  it('says all is running and ready when nothing is left over', () => {
    renderWithProviders(<OverviewKpis kpis={{ ...kpis, pods: { running: 3, total: 3, pending: 0, failed: 0, succeeded: 0 }, workloads: { ready: 4, total: 4 } }} />)
    expect(within(screen.getByRole('group', { name: 'Pods' })).getByText('All running')).toBeTruthy()
    expect(within(screen.getByRole('group', { name: 'Workloads' })).getByText('All replicas ready')).toBeTruthy()
  })

  it('says why CPU and memory are missing instead of a percentage', () => {
    renderWithProviders(<OverviewKpis kpis={{ ...kpis, cpu: null, memory: null, metricsError: 'metrics_unavailable' }} />)
    expect(within(screen.getByRole('group', { name: 'CPU' })).getByText('metrics-server not available')).toBeTruthy()
    cleanup()
    renderWithProviders(<OverviewKpis kpis={{ ...kpis, cpu: null, memory: null, metricsError: 'forbidden' }} />)
    expect(within(screen.getByRole('group', { name: 'Memory' })).getByText('Access denied to the metrics API')).toBeTruthy()
  })

  it('shows a dash for a list that could not be read', () => {
    renderWithProviders(<OverviewKpis kpis={{ ...kpis, nodes: null, workloads: null }} />)
    expect(within(screen.getByRole('group', { name: 'Nodes' })).getByText('-')).toBeTruthy()
    expect(within(screen.getByRole('group', { name: 'Nodes' })).getByText('Not read')).toBeTruthy()
    expect(within(screen.getByRole('group', { name: 'Pods' })).getByText('6 / 9')).toBeTruthy()
  })

  it('draws grey bars in every card while the figures load, not dashes', () => {
    renderWithProviders(<OverviewKpis kpis={null} />)
    for (const name of ['Nodes', 'Pods', 'Workloads', 'CPU', 'Memory']) {
      const card = screen.getByRole('group', { name })
      expect(skeletons(card)).toBe(2)
      expect(card.getAttribute('aria-busy')).toBe('true')
      expect(within(card).queryByText('-')).toBeNull()
    }
  })
})

describe('RestartsList', () => {
  it('lists the pods that restarted most, paged by 8, and opens one', () => {
    const onOpen = vi.fn()
    const pods = [pod('calm', 0), ...Array.from({ length: 10 }, (_, i) => pod(`p${i}`, i + 1))]
    renderWithProviders(<RestartsList pods={pods} onOpen={onOpen} />)
    const rows = screen.getAllByRole('button', { name: /restarts$/ })
    expect(rows).toHaveLength(8)
    expect(rows[0].textContent).toContain('p9')
    expect(screen.queryByText('calm')).toBeNull()
    fireEvent.click(rows[0])
    expect(onOpen).toHaveBeenCalledWith('pod', expect.objectContaining({ name: 'p9' }))
    fireEvent.click(screen.getByRole('button', { name: 'Go to page 2' }))
    expect(screen.getAllByRole('button', { name: /restarts$/ })).toHaveLength(2)
  })

  it('says when no pod restarted', () => {
    renderWithProviders(<RestartsList pods={[pod('calm', 0)]} onOpen={vi.fn()} />)
    expect(screen.getByText('No pod restarts')).toBeTruthy()
  })

  it('draws grey rows while the pods load, and never claims no restart then', () => {
    const { container } = renderWithProviders(<RestartsList pods={null} loading onOpen={vi.fn()} />)
    expect(skeletons(container)).toBeGreaterThan(0)
    expect(screen.queryByText('No pod restarts')).toBeNull()
  })

  it('says the pods could not be read rather than that none restarted', () => {
    renderWithProviders(<RestartsList pods={null} onOpen={vi.fn()} />)
    expect(screen.getByText('Not read')).toBeTruthy()
    expect(screen.queryByText('No pod restarts')).toBeNull()
  })
})

describe('WarningsList', () => {
  const ev = (reason: string, i: number): EventItem =>
    ({ type: 'Warning', reason, message: `${reason} message`, object: `Pod/p${i}`, count: i + 1, firstSeen: '2026-12-01T09:00:00Z', lastSeen: `2026-12-01T10:${String(i).padStart(2, '0')}:00Z` })

  it('lists the warning events, latest first, paged by 8', () => {
    renderWithProviders(<WarningsList events={Array.from({ length: 9 }, (_, i) => ev(`R${i}`, i))} />)
    const items = within(screen.getByRole('list', { name: 'Current warning events' })).getAllByRole('listitem')
    expect(items).toHaveLength(8)
    expect(items[0].textContent).toContain('R8')
    expect(screen.getByText('×9')).toBeTruthy()
  })

  it('says when the events cannot be read, or there are none', () => {
    renderWithProviders(<WarningsList events={[]} error="forbidden" />)
    expect(screen.getByText(/Access denied/)).toBeTruthy()
    cleanup()
    renderWithProviders(<WarningsList events={[]} />)
    expect(screen.getByText('No warning events')).toBeTruthy()
    cleanup()
    renderWithProviders(<WarningsList events={[]} error="unreachable" />)
    expect(screen.getByText('Not read')).toBeTruthy()
    expect(screen.queryByText('No warning events')).toBeNull()
  })

  it('draws grey rows while the events load', () => {
    const { container } = renderWithProviders(<WarningsList events={[]} loading />)
    expect(skeletons(container)).toBeGreaterThan(0)
    expect(screen.queryByText('No warning events')).toBeNull()
  })
})

describe('IssuesPanel', () => {
  it('draws grey rows while it checks', () => {
    const { container } = renderWithProviders(<IssuesPanel issues={[]} loading />)
    expect(skeletons(container)).toBeGreaterThan(0)
    expect(screen.queryByText('Checking...')).toBeNull()
    expect(screen.queryByText('No problems detected.')).toBeNull()
  })

  it('does not claim the cluster is fine when a list could not be read', () => {
    renderWithProviders(<IssuesPanel issues={[]} loading={false} unread />)
    expect(screen.getByText('Not read')).toBeTruthy()
    expect(screen.queryByText('No problems detected.')).toBeNull()
  })
})
