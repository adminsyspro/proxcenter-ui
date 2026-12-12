import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'

import ImportClusterDialog from './ImportClusterDialog'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const SA = { kind: 'ServiceAccount', name: 'ci-bot', namespace: 'apps' }

function stub(validateWithContext: unknown, importAnswer: { status: number; body: unknown } = { status: 201, body: { id: 'c1' } }) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : {}
    if (url === '/api/v1/k8s/clusters/validate') {
      return { ok: true, status: 200, json: async () => (body.context ? { contexts: ['ctx'], ...validateWithContext as object } : { contexts: ['ctx'] }) }
    }
    if (url === '/api/v1/k8s/node-quota') return { ok: true, status: 200, json: async () => ({ licensed: 50, used: 3 }) }
    return { ok: importAnswer.status < 400, status: importAnswer.status, json: async () => importAnswer.body }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

async function fillIn() {
  fireEvent.change(screen.getByRole('textbox', { name: 'Paste or upload kubeconfig' }), { target: { value: 'apiVersion: v1' } })
  fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
  await screen.findByRole('button', { name: 'Refresh' })
  fireEvent.change(screen.getByRole('textbox', { name: 'Cluster name' }), { target: { value: 'dev' } })
}

describe('ImportClusterDialog and the node count of the K8S add-on', () => {
  it('explains, before the import, that the kubeconfig must read the node list, with the role to apply', async () => {
    stub({ connectivity: { state: 'unknown', version: 'v1.30.0' }, nodeAccess: { allowed: false, subject: SA } })
    renderWithProviders(<ImportClusterDialog open onClose={vi.fn()} onImported={vi.fn()} />)
    await fillIn()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    expect(await screen.findByText(/ProxCenter cannot read the node list of this cluster with this kubeconfig/)).toBeTruthy()
    expect(screen.getByText(/the rest of the access can stay limited to a namespace/)).toBeTruthy()
    const yaml = screen.getByText(/kind: ClusterRoleBinding/)
    expect(yaml.textContent).toContain('name: "ci-bot"')
    expect(yaml.textContent).toContain('namespace: "apps"')
    expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Import' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('shows a cluster not checked yet as neutral, never as an error', async () => {
    stub({ sanitizedPreview: { apiServerUrl: 'https://10.0.0.1:6443' }, connectivity: { state: 'unknown', version: 'v1.30.0' }, nodeAccess: { allowed: false, subject: SA } })
    renderWithProviders(<ImportClusterDialog open onClose={vi.fn()} onImported={vi.fn()} />)
    await fillIn()
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    const chip = (await screen.findByText('Not checked yet')).closest('.MuiChip-root')!
    expect(chip.className).not.toMatch(/MuiChip-colorError/)
    expect(chip.className).toMatch(/MuiChip-colorDefault/)
  })

  it('shows the same explanation when the import itself is refused, placeholders when the identity is unknown', async () => {
    stub({ connectivity: { state: 'healthy', nodesReady: 2, nodesTotal: 2 } }, { status: 422, body: { error: 'k8s_nodes_forbidden', subject: null } })
    renderWithProviders(<ImportClusterDialog open onClose={vi.fn()} onImported={vi.fn()} />)
    await fillIn()
    fireEvent.click(screen.getByRole('button', { name: 'Import' }))
    expect(await screen.findByText(/ProxCenter cannot read the node list of this cluster with this kubeconfig/)).toBeTruthy()
    expect(screen.getByText(/kind: ClusterRoleBinding/).textContent).toContain('<service-account>')
    expect(screen.getByText(/replace the subject/)).toBeTruthy()
  })

  it('asks to retry when the cluster did not answer', async () => {
    stub({ connectivity: { state: 'healthy', nodesReady: 2, nodesTotal: 2 } }, { status: 503, body: { error: 'k8s_cluster_unreachable' } })
    renderWithProviders(<ImportClusterDialog open onClose={vi.fn()} onImported={vi.fn()} />)
    await fillIn()
    fireEvent.click(screen.getByRole('button', { name: 'Import' }))
    await waitFor(() => expect(screen.getByText('The cluster did not answer, so its nodes cannot be counted for the Kubernetes add-on. Retry when it is reachable.')).toBeTruthy())
  })
})
