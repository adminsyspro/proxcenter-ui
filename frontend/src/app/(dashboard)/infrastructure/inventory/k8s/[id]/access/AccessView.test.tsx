import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import type { AccessSubject } from '@/lib/k8s/access/model'
import { AccessView } from './AccessView'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const subject = (over: Partial<AccessSubject>): AccessSubject => ({ kind: 'User', name: 'u', key: 'user:u', bindings: 1, clusterAdmin: false, sensitive: false, system: false, ...over })

const SUBJECTS: AccessSubject[] = [
  subject({ name: 'alice', key: 'user:alice', clusterAdmin: true, sensitive: true }),
  subject({ kind: 'ServiceAccount', name: 'deployer', namespace: 'ci', key: 'sa:ci/deployer', bindings: 2, sensitive: true }),
  subject({ kind: 'ServiceAccount', name: 'idle', namespace: 'ci', key: 'sa:ci/idle', bindings: 0 }),
  subject({ kind: 'Group', name: 'devs', key: 'group:devs' }),
  subject({ kind: 'Group', name: 'system:nodes', key: 'group:system:nodes', system: true }),
  ...Array.from({ length: 12 }, (_, i) => subject({ name: `user${String(i).padStart(2, '0')}`, key: `user:user${String(i).padStart(2, '0')}` })),
]

function stub(body: Record<string, unknown> = {}, grantsBody: Record<string, unknown> = {}) {
  const fetchMock = vi.fn(async (url: string) => {
    if (url.includes('subject=')) return { ok: true, status: 200, json: async () => ({ subject: SUBJECTS[1], grants: [], truncated: [], refused: [], failed: [], ...grantsBody }) }
    return { ok: true, status: 200, json: async () => ({ subjects: SUBJECTS, truncated: [], refused: [], failed: [], ...body }) }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const rows = () => within(screen.getByRole('region', { name: /subjects/i })).queryAllByRole('button', { name: /,/ })

describe('AccessView', () => {
  it('says what the view shows and what the computation cannot see in a tooltip by the title', async () => {
    stub()
    renderWithProviders(<AccessView clusterId="c1" />)
    const info = await screen.findByRole('button', { name: /about this view/i })
    expect(screen.queryByText(/Computed from RBAC roles and bindings/)).toBeNull()
    fireEvent.mouseOver(info)
    expect(await screen.findByText(/Computed from RBAC roles and bindings/)).toBeInTheDocument()
    expect(screen.getByText(/The rights of every user, group and service account/)).toBeInTheDocument()
  })

  it('hides system subjects until asked, pages by ten', async () => {
    stub()
    renderWithProviders(<AccessView clusterId="c1" />)
    await waitFor(() => expect(rows()).toHaveLength(10))
    expect(screen.queryByText('system:nodes')).toBeNull()
    fireEvent.click(screen.getByRole('checkbox', { name: /system accounts/i }))
    fireEvent.change(screen.getByRole('textbox', { name: /search/i }), { target: { value: 'nodes' } })
    expect(await screen.findByText('system:nodes')).toBeInTheDocument()
  })

  it('searches by name and filters by kind', async () => {
    stub()
    renderWithProviders(<AccessView clusterId="c1" />)
    await waitFor(() => expect(rows().length).toBeGreaterThan(0))
    fireEvent.change(screen.getByRole('textbox', { name: /search/i }), { target: { value: 'deploy' } })
    await waitFor(() => expect(rows()).toHaveLength(1))
    fireEvent.change(screen.getByRole('textbox', { name: /search/i }), { target: { value: '' } })
    fireEvent.mouseDown(screen.getByRole('combobox', { name: /type/i }))
    fireEvent.click(await screen.findByRole('option', { name: /groups/i }))
    await waitFor(() => expect(rows()).toHaveLength(1))
    expect(screen.getByText('devs')).toBeInTheDocument()
  })

  it('marks cluster-admin and sensitive subjects, and one without binding', async () => {
    stub()
    renderWithProviders(<AccessView clusterId="c1" />)
    await screen.findByText('alice')
    expect(screen.getAllByText('cluster-admin').length).toBeGreaterThan(0)
    expect(screen.getAllByText(/^Sensitive$/).length).toBeGreaterThan(0)
    fireEvent.change(screen.getByRole('textbox', { name: /search/i }), { target: { value: 'idle' } })
    expect(await screen.findByText(/no RBAC binding/i)).toBeInTheDocument()
  })

  it('names the lists the cluster refused and says when the computation is incomplete', async () => {
    stub({ refused: ['rolebindings'], truncated: ['roles'] })
    renderWithProviders(<AccessView clusterId="c1" />)
    expect(await screen.findByText(/rolebindings/)).toBeInTheDocument()
    expect(screen.getByText(/incomplete/i)).toBeInTheDocument()
  })

  it('opens the subject it was given', async () => {
    const fetchMock = stub()
    renderWithProviders(<AccessView clusterId="c1" initialSubject="sa:ci/deployer" />)
    await waitFor(() => expect(fetchMock.mock.calls.some(c => String(c[0]).includes('subject=sa%3Aci%2Fdeployer'))).toBe(true))
    expect(await screen.findByRole('dialog', { name: 'ci/deployer' })).toBeInTheDocument()
  })

  it('names the lists it could not read, apart from those refused', async () => {
    stub({ failed: ['clusterroles'] })
    renderWithProviders(<AccessView clusterId="c1" />)
    expect(await screen.findByText(/could not be read: clusterroles/)).toBeInTheDocument()
  })

  it('rereads the cluster and the open subject on refresh', async () => {
    const fetchMock = stub()
    const { rerender } = renderWithProviders(<AccessView clusterId="c1" initialSubject="sa:ci/deployer" />)
    await screen.findByRole('dialog', { name: 'ci/deployer' })
    rerender(<AccessView clusterId="c1" initialSubject="sa:ci/deployer" refreshTick={1} />)
    await waitFor(() => {
      const urls = fetchMock.mock.calls.map(c => String(c[0]))
      expect(urls.some(u => u.endsWith('/access?refresh=1'))).toBe(true)
      expect(urls.some(u => u.includes('subject=sa%3Aci%2Fdeployer') && u.includes('refresh=1'))).toBe(true)
    })
  })

  it('warns in the subject panel when a list is incomplete, instead of saying there is no right', async () => {
    stub({}, { refused: ['rolebindings'] })
    renderWithProviders(<AccessView clusterId="c1" initialSubject="sa:ci/deployer" />)
    expect(await screen.findByText(/The cluster refused these lists: rolebindings/)).toBeInTheDocument()
    expect(screen.queryByText(/No right granted by RBAC/)).toBeNull()
    expect(screen.getByText(/No right found in the lists that could be read/)).toBeInTheDocument()
  })

  it('puts the search, the type filter and the system toggle on the same line as the counters', async () => {
    stub()
    renderWithProviders(<AccessView clusterId="c1" />)
    const bar = await screen.findByTestId('access-toolbar')
    expect(within(bar).getByRole('textbox', { name: /search/i })).toBeInTheDocument()
    expect(within(bar).getByRole('combobox', { name: /type/i })).toBeInTheDocument()
    expect(within(bar).getByRole('checkbox', { name: /system accounts/i })).toBeInTheDocument()
    expect(within(bar).getByText('Subjects')).toBeInTheDocument()
    expect(within(bar).getByText('Permissions')).toBeInTheDocument()
  })
})

