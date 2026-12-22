import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import type { CephLogEntry } from '@/lib/ceph/cephLog'

import { FILL_COLUMN, lgStyle } from './fillTestUtils'
import LogsTab from './LogsTab'

/*
   ui#1450: the Logs tab of the Ceph cockpit, the cluster log of a node as
   Proxmox shows it, newest line first, debug lines hidden until asked.
*/

const entry = (n: number, level: CephLogEntry['level'], message: string, channel = 'cluster'): CephLogEntry => ({
  n, time: `2026-11-28T17:48:${String(n).padStart(2, '0')}.159601+0100`, daemon: 'mon.pve1', channel, level, message,
})

const fetchMock = vi.fn()
// As the route: the node list comes only with a read that names no node.
const answer = (node: string, entries: CephLogEntry[], named: boolean) => ({ ok: true, status: 200, json: async () => ({ data: { node, ...(named ? {} : { nodes: ['pve1', 'pve2'] }), total: 1993, entries } }) })

beforeEach(() => {
  fetchMock.mockReset()
  fetchMock.mockImplementation(async (url: string) => {
    const named = new URL(url, 'http://x').searchParams.get('node')
    return answer(named || 'pve1', [
      entry(1, 'DBG', 'pgmap v1597: 33 pgs: 33 active+clean'),
      entry(2, 'INF', 'osd.3 boot'),
      entry(3, 'WRN', 'Health check failed: 1 osds down (OSD_DOWN)'),
      entry(4, 'INF', "from='client.admin' cmd=[{\"prefix\": \"osd pool create\"}]: dispatch", 'audit'),
    ], named !== null)
  })
  vi.stubGlobal('fetch', fetchMock)
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

/** The lines of the grid (the header row carries no id). */
const rows = () => screen.getAllByRole('row').filter(r => r.getAttribute('data-id'))
const ids = () => rows().map(r => r.getAttribute('data-id'))

describe('LogsTab', () => {
  it('lists the last lines of the first node, newest first, without the debug lines', async () => {
    renderWithProviders(<LogsTab conn='c1' />)
    await waitFor(() => expect(rows()).toHaveLength(3))
    expect(ids()).toEqual(['4', '3', '2'])
    expect(rows()[1]).toHaveTextContent('2026-11-28 17:48:03')
    expect(rows()[1]).toHaveTextContent('WRN')
    expect(rows()[1]).toHaveTextContent('mon.pve1')
    expect(within(rows()[0]).getByText('audit')).toBeInTheDocument()
    expect(fetchMock.mock.calls[0][0]).toBe('/api/v1/connections/c1/ceph/log')
  })

  it('shows the debug lines on demand, keeps only warnings and errors, and searches', async () => {
    renderWithProviders(<LogsTab conn='c1' />)
    await waitFor(() => expect(rows()).toHaveLength(3))
    fireEvent.click(screen.getByRole('button', { name: 'Debug' }))
    expect(rows()).toHaveLength(4)
    fireEvent.click(screen.getByRole('button', { name: 'Warnings' }))
    expect(ids()).toEqual(['3'])
    fireEvent.click(screen.getByRole('button', { name: 'All' }))
    fireEvent.change(screen.getByRole('textbox', { name: 'Search the log' }), { target: { value: 'BOOT' } })
    expect(ids()).toEqual(['2'])
  })

  it('lists the nodes once, with the first read: no second read of the same node on mount', async () => {
    renderWithProviders(<LogsTab conn='c1' />)
    await waitFor(() => expect(rows()).toHaveLength(3))
    await new Promise(r => setTimeout(r, 50))
    expect(fetchMock.mock.calls.map(([u]) => u)).toEqual(['/api/v1/connections/c1/ceph/log'])
  })

  it('refreshes every 10 s naming its node, so the route skips the node list, and keeps the node list', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    try {
      renderWithProviders(<LogsTab conn='c1' />)
      await waitFor(() => expect(rows()).toHaveLength(3))
      await vi.advanceTimersByTimeAsync(10_500)
      await waitFor(() => expect(fetchMock.mock.calls.map(([u]) => u)).toEqual(['/api/v1/connections/c1/ceph/log', '/api/v1/connections/c1/ceph/log?node=pve1']))
      fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Node' }))
      expect(await screen.findByRole('option', { name: /pve2/ })).toBeInTheDocument()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads the log of the node picked', async () => {
    renderWithProviders(<LogsTab conn='c1' />)
    await waitFor(() => expect(rows()).toHaveLength(3))
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Node' }))
    fireEvent.click(await screen.findByRole('option', { name: /pve2/ }))
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => u === '/api/v1/connections/c1/ceph/log?node=pve2')).toBe(true))
  })

  it('never shows the lines of the node before under the name of a node that cannot be read, and lets another be picked (ui#1617)', async () => {
    const lines = fetchMock.getMockImplementation()!
    fetchMock.mockImplementation(async (url: string) => {
      if (new URL(url, 'http://x').searchParams.get('node') === 'pve2') return { ok: false, status: 500, json: async () => ({ error: 'binary not installed: /usr/bin/ceph-mon' }) }
      return lines(url)
    })
    renderWithProviders(<LogsTab conn='c1' />)
    await waitFor(() => expect(rows()).toHaveLength(3))

    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Node' }))
    fireEvent.click(await screen.findByRole('option', { name: /pve2/ }))
    expect(await screen.findByText('The Ceph log could not be read.')).toBeInTheDocument()
    expect(screen.queryAllByRole('row').filter(r => r.getAttribute('data-id'))).toHaveLength(0)
    expect(screen.getByRole('combobox', { name: 'Node' })).toHaveTextContent('pve2')

    // The picker stays: back to the node that answers.
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Node' }))
    fireEvent.click(await screen.findByRole('option', { name: /pve1/ }))
    await waitFor(() => expect(rows()).toHaveLength(3))
    expect(screen.queryByText('The Ceph log could not be read.')).not.toBeInTheDocument()
  })

  it('says the log could not be read, with no node to pick, when no node can serve it', async () => {
    fetchMock.mockImplementation(async () => ({ ok: false, status: 500, json: async () => ({ error: 'No online node' }) }))
    renderWithProviders(<LogsTab conn='c1' />)
    expect(await screen.findByText('The Ceph log could not be read.')).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'Node' })).toHaveAttribute('aria-disabled', 'true')
  })

  it('fits the page as the Events page does: the grid sits in a slot of its own and pages its lines', async () => {
    renderWithProviders(<LogsTab conn='c1' />)
    await waitFor(() => expect(rows()).toHaveLength(3))
    expect(lgStyle(screen.getByTestId('logs-tab'))).toMatchObject(FILL_COLUMN)
    expect(lgStyle(screen.getByTestId('logs-card'))).toMatchObject(FILL_COLUMN)
    // Out of the flow: the lines never make the page taller, they scroll and page inside.
    expect(screen.getByTestId('logs-grid-slot')).toHaveStyle({ position: 'relative' })
    expect(screen.getByTestId('logs-grid')).toHaveStyle({ position: 'absolute', top: '0px', bottom: '0px' })
    expect(screen.getByRole('columnheader', { name: 'Message' })).toBeInTheDocument()
  })
})
