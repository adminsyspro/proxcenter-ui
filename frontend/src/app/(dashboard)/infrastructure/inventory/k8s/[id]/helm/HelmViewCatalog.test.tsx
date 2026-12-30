import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'

vi.mock('./CatalogDialog', () => ({
  CatalogDialog: (p: any) => p.open ? (
    <div role="dialog">
      <button onClick={() => p.onInstalled({ namespace: 'cache', release: 'redis' })}>finish</button>
      <button onClick={p.onClose}>close</button>
      {p.renderSheet({ name: 'redis', repo: { name: 'bitnami' } }, () => {}, { canManage: true, gitops: false, done: () => {}, close: p.onClose, deploying: () => {} })}
    </div>
  ) : null,
}))
vi.mock('./ChartSheet', () => ({
  ChartSheet: (p: any) => (
    <div>
      <span>{`sheet ${p.source.type}/${p.source.repo}/${p.source.chart}`}</span>
      {p.onOpenInfra && <button onClick={p.onOpenInfra}>sheet-infra</button>}
      <button onClick={p.onClose}>sheet-close</button>
      <span>{typeof p.onDeploying === 'function' ? 'title-wired' : ''}</span>
    </div>
  ),
}))
vi.mock('./HelmReleaseDrawer', () => ({
  HelmReleaseDrawer: (p: any) => <span>{`drawer ${p.openKey ?? p.release ?? 'none'}`}</span>,
}))

import { HelmView } from './HelmView'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

function stubReleases() {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ releases: [], truncated: false }) })))
}

describe('HelmView catalog wiring', () => {
  it('opens the catalog, renders the chart sheet for the package and closes the dialog once installed', async () => {
    stubReleases()
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Install a chart' }))
    expect(screen.getByText('sheet artifacthub/bitnami/redis')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'finish' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('sends the sheet to the infrastructure bricks and closes the catalog', async () => {
    stubReleases()
    const onOpenInfra = vi.fn()
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage onOpenInfra={onOpenInfra} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Install a chart' }))
    fireEvent.click(screen.getByRole('button', { name: 'sheet-infra' }))
    expect(onOpenInfra).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('hands the sheet the close of the catalog and the title of its deployment status', async () => {
    stubReleases()
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage />)
    fireEvent.click(await screen.findByRole('button', { name: 'Install a chart' }))
    expect(screen.getByText('title-wired')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'sheet-close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('closes the catalog on its own close', async () => {
    stubReleases()
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage={false} />)
    fireEvent.click(await screen.findByRole('button', { name: 'Browse the catalog' }))
    expect(screen.getByRole('dialog')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'close' }))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('offers no catalog to a project member: its search reads with a right on the whole cluster', async () => {
    stubReleases()
    renderWithProviders(<HelmView clusterId="c1" namespace="" canManage={false} canBrowseCatalog={false} />)
    expect(await screen.findByText('No Helm release in this cluster.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Browse the catalog' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Install a chart' })).toBeNull()
  })
})
