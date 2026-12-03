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
    const quota = kindByApiKind('namespace')!.columns.find(c => c.key === 'quota')!
    expect(quota.thresholds).toEqual({ warn: 80, crit: 100 })
    expect(kindByApiKind('resourcequota')!.columns.find(c => c.key === 'topRatio')!.thresholds).toEqual({ warn: 80, crit: 100 })
    expect(progressColor(75, quota.thresholds)).toBe(progressColor(10, quota.thresholds))
    expect(progressColor(85, quota.thresholds)).not.toBe(progressColor(75, quota.thresholds))
    expect(progressColor(100, quota.thresholds)).not.toBe(progressColor(85, quota.thresholds))
    expect(progressColor(75)).not.toBe(progressColor(10))
  })
})

