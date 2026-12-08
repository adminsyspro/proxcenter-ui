import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, within } from '@/__tests__/setup/renderWithProviders'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import type { ResourceListItem } from '@/lib/k8s/types'
import type { UpgradeProgress } from '@/lib/k8s/upgradeProgress'
import { WorkerChangeBanner, type WorkerChangeState } from './WorkerChange'
import { ResourceTable } from './ResourceTable'

afterEach(cleanup)

const upgrade: UpgradeProgress = {
  from: 'v1.37.2+k3s1', target: 'v1.37.3+k3s1', startedAt: '2026-12-08T06:33:39Z', endedAt: null, current: 'test-manu-cp-2',
  nodes: [
    { name: 'test-manu-cp-1', role: 'control-plane', step: 'done', at: '2026-12-08T06:34:19Z' },
    { name: 'test-manu-cp-2', role: 'control-plane', step: 'installing', at: '2026-12-08T06:34:21Z' },
    { name: 'test-manu-worker-1', role: 'worker', step: 'waiting', at: null },
  ],
  lines: [
    { level: 'info', message: 'Upgrading from v1.37.2+k3s1 to v1.37.3+k3s1, 3 nodes one by one', createdAt: '2026-12-08T06:33:39Z' },
    { level: 'info', message: 'Cordoning test-manu-cp-1', createdAt: '2026-12-08T06:33:46Z' },
    { level: 'info', message: 'test-manu-cp-1 runs v1.37.3+k3s1', createdAt: '2026-12-08T06:34:19Z' },
    { level: 'info', message: 'Installing v1.37.3+k3s1 on test-manu-cp-2', createdAt: '2026-12-08T06:34:21Z' },
  ],
}
const running: WorkerChangeState = { status: 'scaling', phase: 'upgrade', progress: 35, error: null, layout: null, upgrade }

describe('Upgrade details', () => {
  it('opens from the banner of a running upgrade, node by node in order, with the journal', () => {
    renderWithProviders(<WorkerChangeBanner state={running} onDismissError={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('Upgrade from v1.37.2+k3s1 to v1.37.3+k3s1')).toBeTruthy()
    expect(within(dialog).getByText('1 / 3 nodes')).toBeTruthy()
    const rows = within(dialog).getAllByTestId('upgrade-node')
    expect(rows.map(r => [r.dataset.step, r.textContent?.includes('test-manu')])).toEqual([['done', true], ['installing', true], ['waiting', true]])
    expect(rows[1].textContent).toContain('Installing v1.37.3+k3s1')
    expect(rows[2].textContent).toContain('Waiting')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Journal (4 lines)' }))
    expect(within(screen.getByTestId('upgrade-journal')).getByText('Cordoning test-manu-cp-1')).toBeTruthy()
  })

  it('keeps the details open when the upgrade ends and the banner goes, showing how it ended', () => {
    const { rerender } = renderWithProviders(<WorkerChangeBanner state={running} onDismissError={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    const ended: UpgradeProgress = { ...upgrade, current: null, endedAt: '2026-12-08T06:35:48Z', nodes: upgrade.nodes.map(n => ({ ...n, step: 'done' as const })) }
    rerender(<WorkerChangeBanner state={{ ...running, status: 'completed', progress: 100, upgrade: ended }} onDismissError={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'Details' })).toBeNull()
    const dialog = screen.getByRole('dialog')
    expect(within(dialog).getByText('3 / 3 nodes')).toBeTruthy()
    expect(within(dialog).getAllByTestId('upgrade-node').every(r => r.dataset.step === 'done')).toBe(true)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('offers no link for a worker change, nor for an upgrade whose log could not be read', () => {
    const { rerender } = renderWithProviders(<WorkerChangeBanner state={{ ...running, phase: 'workers', upgrade: null }} onDismissError={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'Details' })).toBeNull()
    rerender(<WorkerChangeBanner state={{ ...running, upgrade: null }} onDismissError={vi.fn()} />)
    expect(screen.queryByRole('button', { name: 'Details' })).toBeNull()
  })

  it('keeps the link and the close button on a failed upgrade', () => {
    const onDismiss = vi.fn()
    const failed = { ...upgrade, current: null, endedAt: '2026-12-08T06:34:40Z', nodes: upgrade.nodes.map(n => (n.step === 'installing' ? { ...n, step: 'failed' as const } : n)) }
    renderWithProviders(<WorkerChangeBanner state={{ ...running, status: 'completed', error: 'install failed', upgrade: failed }} onDismissError={onDismiss} />)
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
    expect(onDismiss).toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Details' }))
    expect(within(screen.getByRole('dialog')).getAllByTestId('upgrade-node')[1].dataset.step).toBe('failed')
  })

  it('turns the icon of the node being upgraded, and only that one', () => {
    const nodes: ResourceListItem[] = ['test-manu-cp-1', 'test-manu-cp-2'].map((name, i) => ({ kind: 'Node', namespace: '', name, uid: `n${i}`, createdAt: '2026-12-06T10:00:00Z', summary: {} }))
    renderWithProviders(<ResourceTable kind={kindByApiKind('node')!} items={nodes} onRowClick={vi.fn()} upgradingNode='test-manu-cp-2' />)
    const spinners = screen.getAllByTestId('node-upgrading')
    expect(spinners).toHaveLength(1)
    expect(spinners[0].closest('tr')?.textContent).toContain('test-manu-cp-2')
    expect(spinners[0].getAttribute('aria-label')).toBe('Being upgraded')
  })
})
