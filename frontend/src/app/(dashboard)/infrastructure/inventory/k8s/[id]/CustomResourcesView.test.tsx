import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import { CustomResourcesView, kindOfCrd, type CrdInfo } from './CustomResourcesView'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const crd = (kind: string, group: string, count: number | null, over: Partial<CrdInfo> = {}): CrdInfo => ({
  name: `${kind.toLowerCase()}s.${group}`, group, version: 'v1', kind, plural: `${kind.toLowerCase()}s`, scope: 'namespaced', columns: [], count, ...over,
})
/** The kinds of the menu (its buttons) and its group titles. */
const entries = () => within(screen.getByTestId('crd-nav')).queryAllByRole('button').map(e => e.textContent)
const titles = () => [...screen.getByTestId('crd-nav').querySelectorAll('.MuiListSubheader-root')].map(e => e.textContent)

const CRDS = [crd('Widget', 'example.com', null), crd('IPAddressPool', 'metallb.io', 1), crd('L2Advertisement', 'metallb.io', 1), crd('BGPPeer', 'metallb.io', 0), crd('Gateway', 'gateway.networking.k8s.io', 0)]

describe('CustomResourcesView', () => {
  it('lists the kinds with objects under their tool, with their count, the empty ones on demand', async () => {
    const f = vi.fn(async (_url: string) => ({ ok: true, status: 200, json: async () => ({ crds: CRDS, truncated: false }) }))
    vi.stubGlobal('fetch', f)
    renderWithProviders(<CustomResourcesView clusterId='c1' namespace='shop' canManage={false} />)
    await waitFor(() => expect(entries().length).toBe(3))
    expect(f.mock.calls[0][0]).toBe('/api/v1/k8s/clusters/c1/custom-resources?namespace=shop')
    expect(entries()).toEqual(['IPAddressPool1', 'L2Advertisement1', 'Widget?'])
    expect(titles()).toEqual(['MetalLB', 'example.com'])
    fireEvent.click(screen.getByRole('checkbox', { name: 'Show empty kinds (2)' }))
    expect(entries()).toHaveLength(5)
    expect(screen.getByText('Gateway API')).toBeTruthy()
  })

  it('says so when no kind has objects', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ crds: [crd('Gateway', 'gateway.networking.k8s.io', 0)] }) })))
    renderWithProviders(<CustomResourcesView clusterId='c1' namespace='' canManage={false} />)
    expect(await screen.findByText(/No kind has objects here/)).toBeTruthy()
  })

  it('builds the table of a kind from its CRD: its own columns as declared', () => {
    const k = kindOfCrd(crd('Certificate', 'cert-manager.io', 2, { columns: [{ name: 'Ready', type: 'string', jsonPath: '.x' }, { name: 'Renewals', type: 'integer', jsonPath: '.y' }] }))
    expect(k.apiKind).toBe('cr:cert-manager.io/v1/certificates')
    expect(k.columns.map(c => [c.key, c.title ?? c.header, c.type])).toEqual([
      ['name', 'name', 'text'], ['namespace', 'namespace', 'text'], ['col0', 'Ready', 'text'], ['col1', 'Renewals', 'number'], ['createdAt', 'age', 'age'],
    ])
  })

  it('gathers the API groups of one tool in one block, tools by name, unknown groups last', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ crds: [
      crd('FRRNodeState', 'frrk8s.metallb.io', 1), crd('HelmChart', 'helm.cattle.io', 3), crd('Addon', 'k3s.cattle.io', 13),
      crd('IPAddressPool', 'metallb.io', 1), crd('Widget', 'example.com', 2),
    ] }) })))
    renderWithProviders(<CustomResourcesView clusterId='c1' namespace='' canManage={false} />)
    await waitFor(() => expect(titles().length).toBe(3))
    expect(titles()).toEqual(['k3s', 'MetalLB', 'example.com'])
    expect(entries()).toEqual(['Addon13', 'HelmChart3', 'FRRNodeState1', 'IPAddressPool1', 'Widget2'])
  })
})
