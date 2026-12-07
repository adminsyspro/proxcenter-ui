import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import type { RegistryPublic } from '@/lib/k8s/registries/types'
import RegistriesPanel from './RegistriesPanel'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const reg = (over: Partial<RegistryPublic> = {}): RegistryPublic => ({
  id: 'g1', name: 'harbor-lab', kind: 'harbor', apiUrl: 'https://h.lab', registryHost: 'h.lab', namespace: null, username: 'robot',
  hasSecret: true, hasCa: false, insecureSkipTlsVerify: false, lastCheckAt: new Date().toISOString(), lastCheckOk: true, lastCheckError: null, createdAt: '',
  ...over,
})

type Answer = { status?: number; body: unknown }
function stub(routes: Record<string, Answer>) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url}`
    const hit = Object.entries(routes).find(([k]) => key.startsWith(k))
    const a = hit?.[1] ?? { status: 404, body: {} }
    return { ok: (a.status ?? 200) < 400, status: a.status ?? 200, json: async () => a.body }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const props = { clusters: [{ id: 'c1', name: 'lab-k3s' }], canManage: true, addOpen: false, onAdd: vi.fn(), onAddClose: vi.fn(), onChanged: vi.fn() }

const usage = {
  uses: { 'proj/web': [{ clusterId: 'c1', clusterName: 'lab-k3s', kind: 'deployment', namespace: 'shop', name: 'web', container: 'app', image: 'h.lab/proj/web:1.2', tag: '1.2' }] },
  clusters: [{ clusterId: 'c1', clusterName: 'lab-k3s', ok: true, truncated: false }, { clusterId: 'c2', clusterName: 'old', ok: false, truncated: false, error: 'unreachable' }],
  readAt: new Date().toISOString(),
}

describe('RegistriesPanel', () => {
  it('shows the empty state with its add button', () => {
    stub({})
    const onAdd = vi.fn()
    renderWithProviders(<RegistriesPanel {...props} registries={[]} onAdd={onAdd} />)
    expect(screen.getByText(/No container registry yet/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Add registry' }))
    expect(onAdd).toHaveBeenCalled()
  })

  it('lists a registry, opens its repositories with their uses and tags', async () => {
    const fetchMock = stub({
      'GET /api/v1/k8s/registries/g1/repositories': { body: { items: [{ name: 'proj/web', ref: 'proj/web', tagCount: 3 }, { name: 'proj/api', ref: 'proj/api' }], truncated: false } },
      'GET /api/v1/k8s/registries/g1/usage': { body: usage },
      'GET /api/v1/k8s/registries/g1/tags': { body: { items: [{ name: 'latest' }, { name: '1.2' }], truncated: true } },
    })
    renderWithProviders(<RegistriesPanel {...props} registries={[reg(), reg({ id: 'g2', name: 'hub', kind: 'dockerhub', registryHost: 'docker.io', namespace: 'acme', lastCheckOk: false, lastCheckError: 'auth_failed' })]} />)
    // The error is an icon whose tooltip and label carry the reason.
    expect(screen.getByLabelText('The registry refused the credentials.')).toBeTruthy()
    expect(screen.queryByText('The registry refused the credentials.')).toBeNull()
    expect(screen.getByText('docker.io/acme')).toBeTruthy()
    fireEvent.click(screen.getByText('harbor-lab'))
    expect(await screen.findByText('2 repositories')).toBeTruthy()
    expect(screen.getByRole('columnheader', { name: 'Tags' })).toBeTruthy()
    expect(screen.queryByRole('columnheader', { name: 'Updated' })).toBeNull()
    expect(await screen.findByText('1 workload on 1 cluster')).toBeTruthy()
    expect(screen.getByText('Could not read the workloads of: old.')).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: 'Search repositories' }), { target: { value: 'api' } })
    expect(screen.queryByText('proj/web')).toBeNull()
    fireEvent.change(screen.getByRole('textbox', { name: 'Search repositories' }), { target: { value: '' } })
    fireEvent.click(screen.getByText('proj/web'))
    expect(await screen.findByText('latest')).toBeTruthy()
    // The tag a workload runs comes first, with its count of workloads.
    const tagRows = screen.getByText('latest').closest('tbody')!.querySelectorAll('tr')
    expect([...tagRows].map(r => r.querySelector('td')?.textContent)).toEqual(['1.2', 'latest'])
    expect(tagRows[0].textContent).toContain('1 workload')
    expect(screen.getByText('First 2 tags shown.')).toBeTruthy()
    expect(screen.getByText('Deployment web')).toBeTruthy()
    expect(fetchMock.mock.calls.some(([u]) => String(u) === '/api/v1/k8s/registries/g1/tags?ref=proj%2Fweb')).toBe(true)
    fireEvent.click(screen.getByText('proj/api'))
    expect(await screen.findByText('No workload of the registered clusters runs this image.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Read the clusters again' }))
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => String(u).endsWith('/usage?refresh=1'))).toBe(true))
  })

  it('pages the workloads of a repository run by many', async () => {
    const many = Array.from({ length: 30 }, (_, i) => ({ clusterId: 'c1', clusterName: 'lab-k3s', kind: 'deployment', namespace: 'load', name: `load-${i}`, container: 'c', image: 'h.lab/proj/web:1', tag: '1' }))
    stub({
      'GET /api/v1/k8s/registries/g1/repositories': { body: { items: [{ name: 'proj/web', ref: 'proj/web' }], truncated: false } },
      'GET /api/v1/k8s/registries/g1/usage': { body: { ...usage, uses: { 'proj/web': many }, clusters: [{ clusterId: 'c1', clusterName: 'lab-k3s', ok: true, truncated: true }] } },
      'GET /api/v1/k8s/registries/g1/tags': { body: { items: [{ name: '1' }], truncated: false } },
    })
    renderWithProviders(<RegistriesPanel {...props} registries={[reg()]} />)
    fireEvent.click(screen.getByText('harbor-lab'))
    expect(await screen.findByText(/more workloads than are read/)).toBeTruthy()
    fireEvent.click(await screen.findByText('proj/web'))
    expect(await screen.findByText('Deployment load-24')).toBeTruthy()
    expect(screen.queryByText('Deployment load-25')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /next page/i }))
    expect(await screen.findByText('Deployment load-25')).toBeTruthy()
  })

  it('says why the repositories cannot be read', async () => {
    stub({ 'GET /api/v1/k8s/registries/g1/repositories': { status: 502, body: { error: 'tls' } }, 'GET /api/v1/k8s/registries/g1/usage': { body: usage } })
    renderWithProviders(<RegistriesPanel {...props} registries={[reg()]} />)
    fireEvent.click(screen.getByText('harbor-lab'))
    expect(await screen.findByText(/certificate is not trusted/)).toBeTruthy()
  })

  it('checks and removes a registry after confirmation', async () => {
    const fetchMock = stub({ 'POST /api/v1/k8s/registries/g1/check': { body: { registry: reg() } }, 'DELETE /api/v1/k8s/registries/g1': { body: { ok: true } } })
    const onChanged = vi.fn()
    renderWithProviders(<RegistriesPanel {...props} registries={[reg()]} onChanged={onChanged} />)
    fireEvent.click(screen.getByRole('button', { name: 'Check the connection' }))
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1))
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    expect(screen.getByText(/Remove harbor-lab from ProxCenter/)).toBeTruthy()
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' }).at(-1)!)
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(2))
    expect(fetchMock.mock.calls.some(([u, init]) => u === '/api/v1/k8s/registries/g1' && init?.method === 'DELETE')).toBe(true)
  })

  it('keeps a failed removal in the dialog', async () => {
    stub({ 'DELETE /api/v1/k8s/registries/g1': { status: 500, body: {} } })
    renderWithProviders(<RegistriesPanel {...props} registries={[reg()]} />)
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' }).at(-1)!)
    expect(await screen.findByText('The operation failed.')).toBeTruthy()
  })

  it('offers the pull secret only with credentials and a cluster, and no action without k8s.manage', async () => {
    stub({})
    const { unmount } = renderWithProviders(<RegistriesPanel {...props} registries={[reg({ hasSecret: false })]} />)
    const key = screen.getByRole('button', { name: 'Write an image pull secret' }) as HTMLButtonElement
    expect(key.disabled).toBe(true)
    // The grey key still says why, through the span around it.
    fireEvent.mouseOver(key.parentElement!)
    expect(await screen.findByRole('tooltip')).toHaveProperty('textContent', 'Add a user and a token to this registry (pencil) to write an image pull secret.')
    unmount()
    renderWithProviders(<RegistriesPanel {...props} canManage={false} registries={[reg()]} />)
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull()
  })
})

describe('tag helpers', () => {
  it('counts the workloads of each tag, no tag meaning latest, and shortens digests', async () => {
    const { tagUseCount, shortDigest, orderTags } = await import('./RegistryRepositories')
    const use = (tag?: string, digest?: string) => ({ clusterId: 'c', clusterName: 'c', kind: 'deployment' as const, namespace: 'n', name: 'w', container: 'c', image: 'i', tag, digest })
    const count = tagUseCount([use('1'), use('1'), use(), use(undefined, 'sha256:abc')])
    expect([...count]).toEqual([['1', 2], ['latest', 1]])
    expect(shortDigest('sha256:0123456789abcdef')).toBe('sha256:0123456789ab')
    expect(shortDigest('0123456789abcdef')).toBe('0123456789ab')
    expect(shortDigest(undefined)).toBe('')
    expect(orderTags([{ name: 'a' }, { name: '1' }], count).map(t => t.name)).toEqual(['1', 'a'])
  })
})
