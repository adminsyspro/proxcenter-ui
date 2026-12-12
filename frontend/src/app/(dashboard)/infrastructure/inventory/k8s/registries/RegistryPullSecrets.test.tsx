import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import type { RegistryPublic } from '@/lib/k8s/registries/types'
import RegistryPullSecrets from './RegistryPullSecrets'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const registry: RegistryPublic = {
  id: 'g1', name: 'lab', kind: 'generic', apiUrl: 'https://h.lab', registryHost: 'h.lab', namespace: null, username: 'robot',
  hasSecret: true, hasCa: false, insecureSkipTlsVerify: false, lastCheckAt: null, lastCheckOk: true, lastCheckError: null, createdAt: '',
}

const row = (over: Record<string, unknown> = {}) => ({
  clusterId: 'c1', clusterName: 'helm-recette', namespace: 'shop', name: 'lab-pull', serviceAccounts: ['default', 'web'], createdAt: null, current: true, ...over,
})

function stub(listings: unknown[], write: { status: number; body: unknown } = { status: 200, body: {} }) {
  let n = 0
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST' || init?.method === 'DELETE') return { ok: write.status < 400, status: write.status, json: async () => write.body }
    if (url.endsWith('/pull-secrets')) {
      const body = listings[Math.min(n++, listings.length - 1)]
      return { ok: body !== null, status: body === null ? 502 : 200, json: async () => body }
    }
    return { ok: false, status: 404, json: async () => ({}) }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('RegistryPullSecrets', () => {
  it('shows nothing until the secrets are read: no second spinner, no count of 0', async () => {
    let answer: (v: unknown) => void = () => {}
    vi.stubGlobal('fetch', vi.fn(() => new Promise(r => { answer = r })))
    renderWithProviders(<RegistryPullSecrets registry={registry} canManage />)
    expect(screen.queryByTestId('registry-pull-secrets')).toBeNull()
    answer({ ok: true, status: 200, json: async () => ({ items: [], clusters: [] }) })
    expect(await screen.findByText('Pull secrets (0)')).toBeTruthy()
  })

  it('lists where the secrets are, who lists them, and an outdated one in orange; says which clusters were not read', async () => {
    stub([{ items: [row(), row({ clusterId: 'c2', clusterName: 'test-manu', namespace: 'apps', serviceAccounts: [], current: false })], clusters: [{ clusterId: 'c3', clusterName: 'lab-k3s', ok: false, truncated: false, error: 'unreachable' }] }])
    renderWithProviders(<RegistryPullSecrets registry={registry} canManage />)
    const rows = await screen.findAllByTestId('pull-secret-row')
    expect(screen.getByText('Pull secrets (2)')).toBeTruthy()
    expect(rows.map(r => r.textContent)).toEqual([
      expect.stringContaining('helm-recetteshoplab-pulldefault, webcurrent'),
      expect.stringContaining('test-manuappslab-pull—outdated'),
    ])
    expect(within(rows[1]).getByTestId('pull-secret-state').dataset.current).toBe('false')
    expect(screen.getByText('Not read: lab-k3s.')).toBeTruthy()
  })

  it('writes a secret again with the current credentials, then reads the list again', async () => {
    const fetchMock = stub([{ items: [row({ current: false })], clusters: [] }, { items: [row()], clusters: [] }])
    renderWithProviders(<RegistryPullSecrets registry={registry} canManage />)
    await screen.findByTestId('pull-secret-row')
    fireEvent.click(screen.getByRole('button', { name: 'Update the token' }))
    expect(await screen.findByText('Token of secret lab-pull of shop updated.')).toBeTruthy()
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!
    expect(post[0]).toBe('/api/v1/k8s/clusters/c1/pull-secrets')
    expect(JSON.parse(String(post[1]!.body))).toEqual({ registryId: 'g1', namespace: 'shop', name: 'lab-pull' })
    await waitFor(() => expect(screen.getByTestId('pull-secret-state').dataset.current).toBe('true'))
  })

  it('removes a secret only after the confirmation says what breaks', async () => {
    const fetchMock = stub([{ items: [row()], clusters: [] }, { items: [], clusters: [] }])
    renderWithProviders(<RegistryPullSecrets registry={registry} canManage />)
    await screen.findByTestId('pull-secret-row')
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    expect(screen.getByText(/The secret lab-pull of namespace shop \(helm-recette\) will be removed, and taken off its service accounts/)).toBeTruthy()
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'DELETE')).toBe(false)
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }))
    expect(await screen.findByText('Secret lab-pull removed from shop.')).toBeTruthy()
    const del = fetchMock.mock.calls.find(([, init]) => init?.method === 'DELETE')!
    expect(del[0]).toBe('/api/v1/k8s/clusters/c1/pull-secrets?namespace=shop&name=lab-pull')
    expect(await screen.findByText('No pull secret written by ProxCenter for this registry.')).toBeTruthy()
  })

  it('offers the token update only on an outdated secret', async () => {
    stub([{ items: [row(), row({ namespace: 'apps', current: false })], clusters: [] }])
    renderWithProviders(<RegistryPullSecrets registry={registry} canManage />)
    const rows = await screen.findAllByTestId('pull-secret-row')
    expect(within(rows[0]).queryByRole('button', { name: 'Update the token' })).toBeNull()
    expect(within(rows[0]).getByRole('button', { name: 'Remove' })).toBeTruthy()
    expect(within(rows[1]).getByRole('button', { name: 'Update the token' })).toBeTruthy()
  })

  it('no action without k8s.manage; updating needs the registry credentials; a refused removal is explained', async () => {
    stub([{ items: [row({ current: false })], clusters: [] }])
    const { unmount } = renderWithProviders(<RegistryPullSecrets registry={registry} canManage={false} />)
    await screen.findByTestId('pull-secret-row')
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull()
    unmount()
    stub([{ items: [row({ current: false })], clusters: [] }], { status: 409, body: { error: 'conflict' } })
    renderWithProviders(<RegistryPullSecrets registry={{ ...registry, hasSecret: false }} canManage />)
    await screen.findByTestId('pull-secret-row')
    expect((screen.getByRole('button', { name: 'Update the token' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Remove' }))
    expect(await screen.findByText('A secret of that name exists and was not written by ProxCenter.')).toBeTruthy()
  })

  it('says when the list could not be read', async () => {
    stub([null])
    renderWithProviders(<RegistryPullSecrets registry={registry} canManage />)
    expect(await screen.findByText('The pull secrets could not be read.')).toBeTruthy()
  })
})
