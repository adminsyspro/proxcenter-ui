import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import type { RegistryPublic } from '@/lib/k8s/registries/types'
import PullSecretDialog, { pickNamespace } from './PullSecretDialog'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const registry: RegistryPublic = {
  id: 'g1', name: 'Harbor Lab', kind: 'harbor', apiUrl: 'https://h.lab', registryHost: 'h.lab', namespace: null, username: 'robot',
  hasSecret: true, hasCa: false, insecureSkipTlsVerify: false, lastCheckAt: null, lastCheckOk: true, lastCheckError: null, createdAt: '',
}

function stub(post: { status: number; body: unknown }) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (init?.method === 'POST') return { ok: post.status < 400, status: post.status, json: async () => post.body }
    if (url.includes('kind=namespace')) return { ok: true, status: 200, json: async () => ({ items: [{ name: 'default' }, { name: 'shop' }] }) }
    return { ok: false, status: 404, json: async () => ({}) }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

describe('PullSecretDialog', () => {
  it('says what it writes where, writes it, and reports the service account', async () => {
    const fetchMock = stub({ status: 201, body: { created: true, serviceAccountUpdated: true } })
    renderWithProviders(<PullSecretDialog open registry={registry} clusters={[{ id: 'c1', name: 'lab-k3s' }]} onClose={vi.fn()} />)
    expect(await screen.findByText(/Writes the secret harbor-lab-pull into the namespace default of lab-k3s and adds it to the service account default/)).toBeTruthy()
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Namespace' }))
    fireEvent.click(await screen.findByRole('option', { name: 'shop' }))
    fireEvent.click(screen.getByRole('button', { name: 'Write the secret' }))
    expect(await screen.findByText(/Secret harbor-lab-pull written into shop\. Added to the service account default\./)).toBeTruthy()
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!
    expect(post[0]).toBe('/api/v1/k8s/clusters/c1/pull-secrets')
    expect(JSON.parse(String(post[1]!.body))).toEqual({ registryId: 'g1', namespace: 'shop', name: 'harbor-lab-pull', serviceAccount: 'default' })
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy()
  })

  it('without a service account, writes the secret only; a conflict is explained', async () => {
    const fetchMock = stub({ status: 409, body: { error: 'conflict' } })
    renderWithProviders(<PullSecretDialog open registry={registry} clusters={[{ id: 'c1', name: 'lab-k3s' }]} onClose={vi.fn()} />)
    await screen.findByText(/Writes the secret/)
    fireEvent.change(screen.getByRole('textbox', { name: 'Service account' }), { target: { value: '' } })
    expect(screen.getByText('Writes the secret harbor-lab-pull into the namespace default of lab-k3s.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Write the secret' }))
    expect(await screen.findByText('A secret of that name exists and was not written by ProxCenter.')).toBeTruthy()
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!
    expect(JSON.parse(String(post[1]!.body)).serviceAccount).toBeUndefined()
  })

  it('keeps the chosen cluster when the dashboard passes a rebuilt cluster list', async () => {
    const fetchMock = stub({ status: 201, body: { created: true, serviceAccountUpdated: false } })
    const list = () => [{ id: 'c1', name: 'ui-k3s' }, { id: 'c2', name: 'lab-k3s' }]
    const { rerender } = renderWithProviders(<PullSecretDialog open registry={registry} clusters={list()} onClose={vi.fn()} />)
    await screen.findByText(/of ui-k3s/)
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Cluster' }))
    fireEvent.click(await screen.findByRole('option', { name: 'lab-k3s' }))
    await screen.findByText(/of lab-k3s/)
    rerender(<PullSecretDialog open registry={{ ...registry }} clusters={list()} onClose={vi.fn()} />)
    expect(await screen.findByText(/of lab-k3s/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Write the secret' }))
    await waitFor(() => expect(fetchMock.mock.calls.some(([u]) => u === '/api/v1/k8s/clusters/c2/pull-secrets')).toBe(true))
  })

  it('refuses an invalid secret name', async () => {
    stub({ status: 201, body: {} })
    renderWithProviders(<PullSecretDialog open registry={registry} clusters={[{ id: 'c1', name: 'lab-k3s' }]} onClose={vi.fn()} />)
    await screen.findByText(/Writes the secret/)
    fireEvent.change(screen.getByRole('textbox', { name: 'Secret name' }), { target: { value: 'Bad_Name' } })
    await waitFor(() => expect((screen.getByRole('button', { name: 'Write the secret' }) as HTMLButtonElement).disabled).toBe(true))
  })
})

describe('PullSecretDialog opened from a cluster', () => {
  const other: RegistryPublic = { ...registry, id: 'g2', name: 'GitLab Shop', kind: 'gitlab', registryHost: 'registry.shop', username: 'deploy' }
  const bare: RegistryPublic = { ...registry, id: 'g0', name: 'Docker Hub', kind: 'dockerhub', registryHost: 'docker.io', username: null, hasSecret: false }

  it('offers the registries with credentials, says whose credentials go in, and writes into the namespace shown', async () => {
    const fetchMock = stub({ status: 201, body: { created: true, serviceAccountUpdated: true } })
    renderWithProviders(
      <PullSecretDialog open registry={null} registries={[bare, registry, other]} clusters={[{ id: 'c1', name: 'lab-k3s' }]} initialNamespace='shop' onClose={vi.fn()} />,
    )
    expect(screen.getByText('Image pull secret in lab-k3s')).toBeTruthy()
    expect(screen.getByTestId('pull-secret-credentials').textContent).toBe('Secret content: the user robot and the token saved with the registry.')
    expect(await screen.findByText(/Writes the secret harbor-lab-pull into the namespace shop of lab-k3s/)).toBeTruthy()
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Registry' }))
    const options = await screen.findAllByRole('option')
    expect(options.map(o => o.textContent)).toEqual(['Harbor Lab · h.lab', 'GitLab Shop · registry.shop'])
    fireEvent.click(options[1])
    expect(screen.getByTestId('pull-secret-credentials').textContent).toBe('Secret content: the user deploy and the token saved with the registry.')
    expect((screen.getByRole('textbox', { name: 'Secret name' }) as HTMLInputElement).value).toBe('gitlab-shop-pull')
    fireEvent.click(screen.getByRole('button', { name: 'Write the secret' }))
    await screen.findByText(/Secret gitlab-shop-pull written into shop/)
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === 'POST')!
    expect(JSON.parse(String(post[1]!.body))).toEqual({ registryId: 'g2', namespace: 'shop', name: 'gitlab-shop-pull', serviceAccount: 'default' })
  })

  it('keeps a typed secret name when another registry is picked', async () => {
    stub({ status: 201, body: { created: true, serviceAccountUpdated: false } })
    renderWithProviders(<PullSecretDialog open registry={null} registries={[registry, other]} clusters={[{ id: 'c1', name: 'lab-k3s' }]} onClose={vi.fn()} />)
    await screen.findByText(/Writes the secret/)
    fireEvent.change(screen.getByRole('textbox', { name: 'Secret name' }), { target: { value: 'my-pull' } })
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Registry' }))
    fireEvent.click(await screen.findByRole('option', { name: 'GitLab Shop · registry.shop' }))
    expect((screen.getByRole('textbox', { name: 'Secret name' }) as HTMLInputElement).value).toBe('my-pull')
  })

  it('without a registry that has credentials, says where to add them and writes nothing', async () => {
    stub({ status: 201, body: {} })
    renderWithProviders(<PullSecretDialog open registry={null} registries={[bare]} clusters={[{ id: 'c1', name: 'lab-k3s' }]} onClose={vi.fn()} />)
    expect(screen.getByText(/No registry has credentials\. Add a user and a token to a registry in Kubernetes, Registries tab\./)).toBeTruthy()
    expect(screen.queryByRole('combobox', { name: 'Registry' })).toBeNull()
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Namespace' })).toBeTruthy())
    expect((screen.getByRole('button', { name: 'Write the secret' }) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('pickNamespace', () => {
  it('keeps the choice the cluster has, else default, else the first', () => {
    expect(pickNamespace(null, 'shop')).toBe('')
    expect(pickNamespace(['default', 'shop'], 'shop')).toBe('shop')
    expect(pickNamespace(['default', 'shop'], 'gone')).toBe('default')
    expect(pickNamespace(['kube-system', 'shop'], '')).toBe('kube-system')
  })
})
