import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import type { ResourceListItem } from '@/lib/k8s/types'
import { ClusterStatus } from './ClusterStatus'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const node = (name: string, summary: Record<string, string> = {}): ResourceListItem =>
  ({ kind: 'Node', name, uid: name, createdAt: '', summary: { ready: 'True', unschedulable: 'false', ...summary } })
const pod = (name: string, summary: Record<string, string> = {}): ResourceListItem =>
  ({ kind: 'Pod', name, namespace: 'shop', uid: name, createdAt: '', summary: { phase: 'Running', ready: '1/1', restarts: '0', ...summary } })

function stubCerts(ok: boolean, apiServerError?: string) {
  const body = { certificates: [{ id: 'ca', subject: 'CN=k3s-server-ca', notAfter: '2036-01-01T00:00:00.000Z' }], ...(apiServerError ? { apiServerError } : {}) }
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok, status: ok ? 200 : 502, json: async () => (ok ? body : { error: 'unreachable' }) })))
}

function render() {
  const onOpen = vi.fn()
  const onOpenNamespace = vi.fn()
  renderWithProviders(
    <ClusterStatus
      clusterId="c1"
      nodes={[node('cp-1'), node('w-1', { ready: 'False' })]}
      pods={[pod('web'), pod('crash', { ready: '0/1', reason: 'CrashLoopBackOff' })]}
      onOpen={onOpen}
      onOpenNamespace={onOpenNamespace}
    />,
  )
  return { onOpen, onOpenNamespace }
}

describe('ClusterStatus', () => {
  it('shows four groups with the count of each state in their title', async () => {
    stubCerts(true)
    render()
    for (const title of ['Nodes', 'Node conditions', 'Pods', 'Certificates']) expect(screen.getByRole('region', { name: title })).toBeTruthy()
    const nodes = screen.getByRole('region', { name: 'Nodes' })
    expect(within(nodes).getByLabelText('1 healthy')).toBeTruthy()
    expect(within(nodes).getByLabelText('1 failing')).toBeTruthy()
    expect(await screen.findByRole('img', { name: /^Certificate authority, Expires in/ })).toBeTruthy()
    expect(fetch).toHaveBeenCalledWith('/api/v1/k8s/clusters/c1/certificates', expect.anything())
  })

  it('says why a cell is not green and opens what it stands for', async () => {
    stubCerts(true)
    const { onOpen } = render()
    const crash = screen.getByRole('button', { name: /^crash/ })
    fireEvent.mouseOver(crash)
    expect(await screen.findByText('Crash loop (CrashLoopBackOff)')).toBeTruthy()
    fireEvent.click(crash)
    expect(onOpen).toHaveBeenCalledWith('pod', expect.objectContaining({ name: 'crash', namespace: 'shop' }))
    expect(screen.getByRole('button', { name: 'w-1 · Ready, Node not ready' })).toBeTruthy()
    fireEvent.keyDown(screen.getByRole('button', { name: /^w-1, Node not ready/ }), { key: 'Enter' })
    expect(onOpen).toHaveBeenCalledWith('node', expect.objectContaining({ name: 'w-1' }))
  })

  it('says the certificates could not be read', async () => {
    stubCerts(false)
    render()
    await waitFor(() => expect(within(screen.getByRole('region', { name: 'Certificates' })).getByText('Not read')).toBeTruthy())
  })

  it('opens the pods of a namespace when they are grouped', () => {
    stubCerts(true)
    const onOpenNamespace = vi.fn()
    const many = Array.from({ length: 151 }, (_, i) => pod(`p${i}`))
    renderWithProviders(<ClusterStatus clusterId="c1" nodes={[]} pods={many} onOpen={vi.fn()} onOpenNamespace={onOpenNamespace} />)
    expect(screen.getByRole('region', { name: 'Pods by namespace' })).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /^shop/ }))
    expect(onOpenNamespace).toHaveBeenCalledWith('shop')
  })

  it('says the pod list stops at the first 500', () => {
    stubCerts(true)
    renderWithProviders(<ClusterStatus clusterId="c1" nodes={[]} pods={[pod('web')]} podsTruncated onOpen={vi.fn()} onOpenNamespace={vi.fn()} />)
    expect(within(screen.getByRole('region', { name: 'Pods' })).getByText('Incomplete data (first 500 pods).')).toBeTruthy()
  })

  it('says the nodes or pods could not be read rather than none', () => {
    stubCerts(true)
    renderWithProviders(<ClusterStatus clusterId="c1" nodes={null} pods={null} onOpen={vi.fn()} onOpenNamespace={vi.fn()} />)
    expect(within(screen.getByRole('region', { name: 'Nodes' })).getByText('Not read')).toBeTruthy()
    expect(within(screen.getByRole('region', { name: 'Node conditions' })).getByText('Not read')).toBeTruthy()
    expect(within(screen.getByRole('region', { name: 'Pods' })).getByText('Not read')).toBeTruthy()
  })

  it('shows the API server certificate as unknown when it could not be read', async () => {
    stubCerts(true, 'unreachable')
    render()
    expect(await screen.findByRole('img', { name: 'API server, Not read' })).toBeTruthy()
  })
})
