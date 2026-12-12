import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import type { TimelineEntry } from '@/lib/k8s/server/timeline'
import { HistoryList } from './HistoryList'

afterEach(() => cleanup())

const entry = (i: number): TimelineEntry => ({ source: 'event', at: '2026-12-01T10:00:00Z', kind: 'pod', namespace: 'shop', name: `pod-${i}`, type: 'Normal', reason: 'Pulled', message: `m${i}`, count: 1 })

describe('HistoryList', () => {
  it('shows the last page when the entries shrink below the page asked', () => {
    renderWithProviders(<HistoryList entries={Array.from({ length: 30 }, (_, i) => entry(i))} page={4} pageSize={25} onPage={() => undefined} />)
    expect(screen.getByText('pod-29')).toBeTruthy()
    expect(screen.queryByText('pod-0')).toBeNull()
  })

  it('opens the resource of an entry on a click or with the keyboard, and changes page', () => {
    const onOpen = vi.fn()
    const onPage = vi.fn()
    renderWithProviders(<HistoryList entries={Array.from({ length: 30 }, (_, i) => entry(i))} page={1} pageSize={25} onPage={onPage} onOpen={onOpen} />)
    const rows = screen.getAllByRole('button', { name: /pod-/ })
    fireEvent.click(rows[0])
    fireEvent.keyDown(rows[1], { key: 'Enter' })
    fireEvent.keyDown(rows[2], { key: 'a' })
    expect(onOpen.mock.calls.map(c => c[0].name)).toEqual(['pod-0', 'pod-1'])
    fireEvent.click(screen.getByRole('button', { name: 'Go to page 2' }))
    expect(onPage).toHaveBeenCalledWith(2)
  })
})
