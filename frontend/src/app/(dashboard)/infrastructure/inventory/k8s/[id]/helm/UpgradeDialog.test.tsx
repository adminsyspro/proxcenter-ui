import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup } from '@testing-library/react'
import { renderWithProviders, screen, waitFor, fireEvent } from '@/__tests__/setup/renderWithProviders'

let sheetProps: any = null
vi.mock('./ChartSheet', () => ({
  ChartSheet: (props: any) => {
    sheetProps = props
    return <div data-testid="sheet">{props.source.repo}/{props.source.chart}</div>
  },
}))

import { UpgradeDialog } from './UpgradeDialog'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  sheetProps = null
})

type Answer = { status?: number; body: unknown }
function stub(routes: Record<string, Answer>) {
  const fetchMock = vi.fn(async (url: string) => {
    const hit = Object.entries(routes).filter(([k]) => `GET ${url}`.startsWith(k)).sort((a, b) => b[0].length - a[0].length)[0]
    const a = hit?.[1] ?? { status: 404, body: { error: 'not_found' } }
    return { ok: (a.status ?? 200) < 400, status: a.status ?? 200, json: async () => a.body }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const BASE = '/api/v1/k8s/clusters/c1'
const SOURCE = `GET ${BASE}/helm/releases/web/shop/source`
const SEARCH = `GET ${BASE}/helm/catalog/search`
const GITOPS = `GET ${BASE}/gitops`
const release = { namespace: 'web', name: 'shop', chartName: 'grafana', chartVersion: '8.4.0' }
const pkg = (id: string, name: string, repo: string) => ({
  id, name, description: '', version: '1.0.0', appVersion: '', logoImageId: '', stars: 1, official: false, signed: false, deprecated: false, hasSchema: false,
  repo: { name: repo, displayName: repo, organization: '', official: false, verifiedPublisher: false },
})
const open = (extra: Record<string, unknown> = {}) => renderWithProviders(
  <UpgradeDialog clusterId="c1" release={release} open onClose={vi.fn()} onChanged={vi.fn()} {...extra} />,
)

describe('UpgradeDialog', () => {
  it('goes straight to the sheet when the source is known, without any search', async () => {
    const fetchMock = stub({
      [SOURCE]: { body: { source: { type: 'artifacthub', repo: 'grafana', chart: 'grafana' }, values: 'replicas: 2\n' } },
      [GITOPS]: { body: { rows: [{ tool: 'flux' }] } },
    })
    open({ fluxOwner: 'shop-hr' })
    expect((await screen.findByTestId('sheet')).textContent).toBe('grafana/grafana')
    expect(sheetProps.upgrade).toEqual({ namespace: 'web', release: 'shop', currentVersion: '8.4.0', overridesYaml: 'replicas: 2\n' })
    expect(sheetProps.fluxOwner).toBe('shop-hr')
    await waitFor(() => expect(sheetProps.gitops).toEqual(['flux']))
    expect(fetchMock.mock.calls.some(c => String(c[0]).includes('/catalog/search'))).toBe(false)
  })

  it('searches the chart name when the source is unknown, offers only the charts of that very name, then the sheet on a pick', async () => {
    const fetchMock = stub({
      [SOURCE]: { body: { source: null, values: 'a: 1\n' } },
      [SEARCH]: { body: { packages: [pkg('1', 'grafana-agent', 'agentrepo'), pkg('2', 'grafana', 'grafanarepo'), pkg('3', 'grafana', 'community')], total: 3 } },
    })
    open()
    expect(await screen.findByText("This release was not installed from ProxCenter. Choose the chart it comes from.")).toBeTruthy()
    expect(await screen.findByRole('list', { name: 'Matching charts' })).toBeTruthy()
    const names = screen.getAllByTestId('candidate').map(n => n.textContent)
    expect(names).toHaveLength(2)
    expect(names[0]).toContain('grafanarepo')
    expect(names[1]).toContain('community')
    // A chart of another name is never offered: an upgrade keeps the chart.
    expect(screen.queryByText('grafana-agent')).toBeNull()
    expect(screen.queryByText('agentrepo')).toBeNull()
    expect(String(fetchMock.mock.calls.find(c => String(c[0]).includes('/catalog/search'))![0])).toContain('q=grafana')
    fireEvent.click(screen.getAllByTestId('candidate')[0])
    expect((await screen.findByTestId('sheet')).textContent).toBe('grafanarepo/grafana')
    expect(sheetProps.upgrade.overridesYaml).toBe('a: 1\n')
  })

  it('says so when Artifact Hub has no chart of this name', async () => {
    stub({ [SOURCE]: { body: { source: null, values: '' } }, [SEARCH]: { body: { packages: [], total: 0 } } })
    open()
    expect(await screen.findByText('No chart of this name in Artifact Hub')).toBeTruthy()
    expect(screen.queryByTestId('sheet')).toBeNull()
  })

  it('charts of other names only: the same message, nothing to pick', async () => {
    stub({ [SOURCE]: { body: { source: null, values: '' } }, [SEARCH]: { body: { packages: [pkg('1', 'grafana-agent', 'agentrepo'), pkg('2', 'grafana-operator', 'oprepo')], total: 2 } } })
    open()
    expect(await screen.findByText('No chart of this name in Artifact Hub')).toBeTruthy()
    expect(screen.queryAllByTestId('candidate')).toHaveLength(0)
    expect(screen.queryByText('grafana-agent')).toBeNull()
  })

  it('hands the sheet Close and the end; narrows and takes the title of the deployment status', async () => {
    stub({
      [SOURCE]: { body: { source: { type: 'artifacthub', repo: 'grafana', chart: 'grafana' }, values: '' } },
      [GITOPS]: { body: { rows: [] } },
    })
    const onClose = vi.fn()
    const onChanged = vi.fn()
    open({ onClose, onChanged })
    await screen.findByTestId('sheet')
    expect(screen.getByRole('dialog').className).toContain('MuiDialog-paperWidthMd')
    expect(sheetProps.onClose).toBe(onClose)
    act(() => sheetProps.onDeploying('Upgrading shop'))
    expect(screen.getByText('Upgrading shop')).toBeTruthy()
    expect(screen.getByRole('dialog').className).toContain('MuiDialog-paperWidthSm')
    act(() => sheetProps.onDeploying(null))
    expect(screen.getByRole('dialog').className).toContain('MuiDialog-paperWidthMd')
    act(() => sheetProps.onDone({ namespace: 'web', release: 'shop' }))
    expect(onChanged).toHaveBeenCalledTimes(1)
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('does nothing while closed', () => {
    const fetchMock = stub({})
    renderWithProviders(<UpgradeDialog clusterId="c1" release={release} open={false} onClose={vi.fn()} onChanged={vi.fn()} />)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
