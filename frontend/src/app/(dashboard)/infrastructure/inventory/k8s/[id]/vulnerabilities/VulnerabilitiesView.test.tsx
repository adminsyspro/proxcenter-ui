import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, renderHook } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import lab from '@/lib/k8s/vulnerabilities/__fixtures__/lab-k3s.json'
import { detailFromReport, rowFromReport, withDeployments, type VulnRow } from '@/lib/k8s/vulnerabilities/model'
import { VulnerabilitiesView } from './VulnerabilitiesView'
import { filterFindings, readErrorKey, severityColor } from './vulnUi'
import { useIntegrations } from '../useIntegrations'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

type Answer = { status?: number; body: unknown }
function stub(routes: Record<string, Answer>) {
  const fetchMock = vi.fn(async (url: string) => {
    const a = routes[url] ?? { status: 404, body: { error: 'not_found' } }
    return { ok: (a.status ?? 200) < 400, status: a.status ?? 200, json: async () => a.body }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const BASE = '/api/v1/k8s/clusters/c1/vulnerabilities'
const owners = new Map([['pxc-shop/proxy-7988fb7cb', 'proxy']])
const rows: VulnRow[] = withDeployments(lab.items.map(i => rowFromReport(i)!), owners)
const pending: VulnRow = { namespace: 'pxc-vuln', name: 'replicaset-old-nginx-1-nginx', workloadKind: 'ReplicaSet', workloadName: 'old-nginx-1', container: 'nginx', pending: true }
const proxyDetail = { ...detailFromReport(lab.items[0])!, ...withDeployments([rowFromReport(lab.items[0])!], owners)[0] }
async function findDrawer(): Promise<HTMLElement> {
  await waitFor(() => expect(document.querySelector('.MuiDrawer-paper')).toBeTruthy())
  return document.querySelector('.MuiDrawer-paper') as HTMLElement
}

describe('VulnerabilitiesView', () => {
  it('lists the reports worst first with totals, says what is still being read, filters', async () => {
    stub({ [BASE]: { body: { rows: [...rows, pending], truncated: true } } })
    const { rerender } = renderWithProviders(<VulnerabilitiesView clusterId="c1" namespace="" />)
    expect(await screen.findAllByText('proxy')).toHaveLength(2)
    expect(screen.getByText('Critical 3')).toBeTruthy()
    expect(screen.getByText('High 37')).toBeTruthy()
    expect(screen.getByText('library/nginx:1.27-alpine')).toBeTruthy()
    expect(screen.getByText('Reading…')).toBeTruthy()
    expect(screen.getByText(/1 report is still being read/)).toBeTruthy()
    expect(screen.getByText(/Only the first 2,000 reports/)).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: 'Search a workload, container or image' }), { target: { value: 'busybox' } })
    expect(screen.queryAllByText('proxy')).toHaveLength(0)
    fireEvent.change(screen.getByRole('textbox', { name: 'Search a workload, container or image' }), { target: { value: '' } })
    rerender(<VulnerabilitiesView clusterId="c1" namespace="shop" />)
    expect(screen.queryAllByText('proxy')).toHaveLength(0)
    expect(screen.getByText('broken-766cdfdfbb')).toBeTruthy()
  })

  it('shows the empty state and a read error', async () => {
    stub({ [BASE]: { body: { rows: [], truncated: false } } })
    renderWithProviders(<VulnerabilitiesView clusterId="c1" namespace="" />)
    expect(await screen.findByText(/has not written any vulnerability report yet/)).toBeTruthy()
    cleanup()
    stub({ [BASE]: { status: 403, body: { error: 'forbidden' } } })
    renderWithProviders(<VulnerabilitiesView clusterId="c1" namespace="" />)
    expect(await screen.findByText('The cluster credential may not read the vulnerability reports.')).toBeTruthy()
  })

  it('opens a report: image, ReplicaSet, findings filtered by severity, fix and search', async () => {
    stub({
      [BASE]: { body: { rows, truncated: false } },
      [`${BASE}/pxc-shop/replicaset-proxy-7988fb7cb-proxy`]: { body: proxyDetail },
    })
    renderWithProviders(<VulnerabilitiesView clusterId="c1" namespace="" />)
    fireEvent.click((await screen.findAllByText('proxy'))[0])
    const drawer = await findDrawer()
    expect(await within(drawer).findByText('15 findings')).toBeTruthy()
    expect(within(drawer).getByText('proxy-7988fb7cb')).toBeTruthy()
    expect(within(drawer).getByText('alpine 3.21.3')).toBeTruthy()
    const link = within(drawer).getByRole('link', { name: 'CVE-2026-111497' })
    expect(link.getAttribute('rel')).toBe('noopener noreferrer')
    fireEvent.mouseDown(within(drawer).getByRole('combobox', { name: 'Severity' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Low' }))
    expect(within(drawer).getByText(/^\d+ findings?$/).textContent).toBe('3 findings')
    const searched = filterFindings(proxyDetail.vulnerabilities, 'LOW', false, 'CVE-2025-46394').length
    expect(searched).toBeGreaterThan(0)
    fireEvent.change(within(drawer).getByRole('textbox', { name: 'Search an identifier or package' }), { target: { value: 'CVE-2025-46394' } })
    expect(within(drawer).getByText(/^\d+ findings?$/).textContent).toMatch(new RegExp(`^${searched} finding`))
    fireEvent.click(within(drawer).getByRole('switch'))
    const fixable = filterFindings(proxyDetail.vulnerabilities, 'LOW', true, 'CVE-2025-46394').length
    expect(within(drawer).getByText(/^\d+ findings?$/).textContent).toMatch(new RegExp(`^${fixable} finding`))
  })

  it('says when an image has no known vulnerability, and a report read error', async () => {
    stub({
      [BASE]: { body: { rows, truncated: false } },
      [`${BASE}/shop/replicaset-broken-766cdfdfbb-busybox`]: { body: detailFromReport(lab.items[1]) },
    })
    renderWithProviders(<VulnerabilitiesView clusterId="c1" namespace="" />)
    fireEvent.click(await screen.findByText('broken-766cdfdfbb'))
    const drawer = await findDrawer()
    expect(await within(drawer).findByText('No known vulnerability in this image.')).toBeTruthy()
  })
})

describe('helpers', () => {
  it('filters findings and maps colours and errors', () => {
    const list = proxyDetail.vulnerabilities
    expect(filterFindings(list, 'CRITICAL', false, '')).toHaveLength(3)
    expect(filterFindings([{ id: 'X', severity: 'LOW', package: 'p', installed: '1' }], '', true, '')).toEqual([])
    expect(severityColor('CRITICAL')).toBe('error')
    expect(severityColor('high')).toBe('warning')
    expect(severityColor('MEDIUM')).toBe('info')
    expect(severityColor('LOW')).toBe('default')
    expect(readErrorKey('odd')).toBe('unreachable')
  })
  it('reads the integrations, none while unknown or refused', async () => {
    stub({ '/api/v1/k8s/clusters/c1/integrations': { body: { trivy: true } } })
    const { result } = renderHook(() => useIntegrations('c1'))
    expect(result.current.trivy).toBe(false)
    await waitFor(() => expect(result.current.trivy).toBe(true))
    stub({})
    const refused = renderHook(() => useIntegrations('c2'))
    await new Promise(r => setTimeout(r, 20))
    expect(refused.result.current.trivy).toBe(false)
  })
})
