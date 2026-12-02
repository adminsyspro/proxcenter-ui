import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '@testing-library/react'
import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import ClusterCard, { type K8sClusterRow } from './ClusterCard'

afterEach(cleanup)

const COLUMNS = ['distro', 'nodes', 'pods', 'cpu', 'ram', 'connection', 'health', 'checked']

const columnsOf = (card: HTMLElement) =>
  [...card.querySelectorAll<HTMLElement>('[data-col]')].map(el => ({ col: el.dataset.col, width: el.style.width || getComputedStyle(el).width }))

describe('ClusterCard columns', () => {
  it('keeps every column, at the same width, whether its figure is known or not', () => {
    const full: K8sClusterRow = {
      id: 'a', name: 'ui-k3s', distro: 'k3s', version: 'v1.37.2+k3s1', healthState: 'healthy',
      healthDetail: { nodesReady: 2, nodesTotal: 2 }, lastHealthAt: new Date().toISOString(), proxmoxConnectionId: 'c1',
    }
    const bare: K8sClusterRow = { id: 'b', name: 'lab-k3s', healthState: 'healthy' }
    renderWithProviders(
      <>
        <div data-testid="full"><ClusterCard cluster={full} util={{ cpuPct: 2, memPct: 41 }} pods={{ count: 9, truncated: false }} connectionName="PVE-PROD" /></div>
        <div data-testid="bare"><ClusterCard cluster={bare} /></div>
      </>,
    )
    const full$ = columnsOf(screen.getByTestId('full'))
    const bare$ = columnsOf(screen.getByTestId('bare'))
    expect(full$.map(c => c.col)).toEqual(COLUMNS)
    expect(bare$).toEqual(full$)
    expect(full$.every(c => c.width && c.width !== 'auto')).toBe(true)
  })

  it('names a cut health label in its tooltip', () => {
    renderWithProviders(<ClusterCard cluster={{ id: 'c', name: 'x', healthState: 'auth_failed', lastHealthAt: new Date().toISOString() }} />)
    expect(screen.getByTitle('Authentication failed')).toBeTruthy()
  })
})
