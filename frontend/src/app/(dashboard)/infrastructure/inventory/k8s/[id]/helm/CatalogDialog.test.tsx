import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import { CatalogDialog } from './CatalogDialog'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

type Answer = { status?: number; body: unknown }
function stub(routes: Record<string, Answer>) {
  const fetchMock = vi.fn(async (url: string) => {
    const hit = Object.entries(routes).filter(([k]) => url.startsWith(k)).sort((a, b) => b[0].length - a[0].length)[0]
    const a = hit?.[1] ?? { status: 404, body: { error: 'not_found' } }
    return { ok: (a.status ?? 200) < 400, status: a.status ?? 200, json: async () => a.body }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const BASE = '/api/v1/k8s/clusters/c1'
const SEARCH = `${BASE}/helm/catalog/search`
const GITOPS = `${BASE}/gitops`
const pkg = (over: Record<string, unknown> = {}) => ({
  id: 'p1', name: 'grafana', description: 'Dashboards', version: '8.5.0', appVersion: '11.2.0', logoImageId: 'img1', stars: 1234,
  official: true, signed: true, deprecated: false, hasSchema: false,
  repo: { name: 'grafana', displayName: 'Grafana', organization: 'grafana', official: true, verifiedPublisher: true },
  ...over,
})
const calls = (m: ReturnType<typeof stub>, prefix: string) => m.mock.calls.filter(c => String(c[0]).startsWith(prefix))

async function type(value: string) {
  fireEvent.change(screen.getByRole('textbox', { name: 'Search the catalog' }), { target: { value } })
}
async function settle(ms = 450) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms) })
}
function mount(props: Partial<React.ComponentProps<typeof CatalogDialog>> = {}) {
  return renderWithProviders(<CatalogDialog clusterId="c1" open canManage onClose={() => {}} onInstalled={() => {}} {...props} />)
}

describe('CatalogDialog', () => {
  it('does not call the catalog for one character, then once after the debounce', async () => {
    vi.useFakeTimers()
    const f = stub({ [GITOPS]: { body: { rows: [] } }, [SEARCH]: { body: { packages: [pkg()], total: 1 } } })
    mount()
    await settle(0)
    await type('g')
    await settle()
    expect(calls(f, SEARCH)).toHaveLength(0)
    await type('gra')
    await type('grafana')
    await settle(399)
    expect(calls(f, SEARCH)).toHaveLength(0)
    await settle(5)
    expect(calls(f, SEARCH)).toHaveLength(1)
    expect(String(calls(f, SEARCH)[0][0])).toBe(`${SEARCH}?q=grafana&page=1`)
    expect(screen.getByText('grafana')).toBeTruthy()
  })

  it('shows the chips, versions and stars of a package', async () => {
    vi.useFakeTimers()
    stub({ [GITOPS]: { body: { rows: [] } }, [SEARCH]: { body: { packages: [pkg({ deprecated: true })], total: 1 } } })
    mount()
    await type('grafana')
    await settle()
    expect(screen.getByText('Official')).toBeTruthy()
    expect(screen.getByLabelText('Verified publisher')).toBeTruthy()
    expect(screen.getByLabelText('Signed')).toBeTruthy()
    expect(screen.getByText('Deprecated')).toBeTruthy()
    expect(screen.getByText('8.5.0')).toBeTruthy()
    expect(screen.getByText('app 11.2.0')).toBeTruthy()
    expect(screen.getByText('1234')).toBeTruthy()
  })

  it('warns when the cluster runs Argo CD', async () => {
    stub({ [GITOPS]: { body: { rows: [{ tool: 'argocd' }, { tool: 'argocd' }] } } })
    mount()
    expect(await screen.findByText(/managed by Argo CD: a manual installation/)).toBeTruthy()
  })

  it('translates a catalog failure', async () => {
    vi.useFakeTimers()
    stub({ [GITOPS]: { body: { rows: [] } }, [SEARCH]: { status: 502, body: { error: 'catalog_unreachable' } } })
    mount()
    await type('grafana')
    await settle()
    expect(screen.getByText('Artifact Hub cannot be reached from ProxCenter.')).toBeTruthy()
  })

  it('translates the rate limit', async () => {
    vi.useFakeTimers()
    stub({ [GITOPS]: { body: { rows: [] } }, [SEARCH]: { status: 429, body: { error: 'catalog_rate_limited' } } })
    mount()
    await type('grafana')
    await settle()
    expect(screen.getByText('Artifact Hub is limiting searches for now. Try again in a minute.')).toBeTruthy()
  })

  it('asks for page 2 when the page changes', async () => {
    vi.useFakeTimers()
    const f = stub({ [GITOPS]: { body: { rows: [] } }, [SEARCH]: { body: { packages: [pkg()], total: 45 } } })
    mount()
    await type('grafana')
    await settle()
    fireEvent.click(screen.getByRole('button', { name: /next page/i }))
    await settle(0)
    expect(calls(f, SEARCH).map(c => String(c[0]))).toContain(`${SEARCH}?q=grafana&page=2`)
  })

  it('shows a package with no description and no application version', async () => {
    vi.useFakeTimers()
    stub({ [GITOPS]: { body: { rows: [] } }, [SEARCH]: { body: { packages: [pkg({ description: '', appVersion: '', logoImageId: '', stars: 0, official: false, signed: false, repo: { name: 'x', displayName: '', organization: '', official: false, verifiedPublisher: false } })], total: 1 } } })
    mount()
    await type('grafana')
    await settle()
    expect(screen.getByText('grafana')).toBeTruthy()
    expect(screen.queryByText(/^app /)).toBeNull()
    expect(screen.queryByText('Official')).toBeNull()
    expect(screen.queryByLabelText('Verified publisher')).toBeNull()
    expect(screen.queryByLabelText('Signed')).toBeNull()
  })

  it('opens the sheet of a row and comes back to the same search and page', async () => {
    vi.useFakeTimers()
    const f = stub({ [GITOPS]: { body: { rows: [] } }, [SEARCH]: { body: { packages: [pkg()], total: 45 } } })
    mount({ renderSheet: (p, back) => <button onClick={back}>sheet of {p.name}</button> })
    await type('grafana')
    await settle()
    fireEvent.click(screen.getByRole('button', { name: /next page/i }))
    await settle(0)
    fireEvent.click(screen.getByText('grafana'))
    fireEvent.click(screen.getByText('sheet of grafana'))
    expect((screen.getByRole('textbox', { name: 'Search the catalog' }) as HTMLInputElement).value).toBe('grafana')
    expect(screen.getByText(/21.40 of 45|21–40 of 45/)).toBeTruthy()
    expect(calls(f, SEARCH)).toHaveLength(2)
  })

  it('hands its sheet the GitOps tools, the right and the end of an install', async () => {
    vi.useFakeTimers()
    stub({ [GITOPS]: { body: { rows: [{ tool: 'flux' }] } }, [SEARCH]: { body: { packages: [pkg()], total: 1 } } })
    const onInstalled = vi.fn()
    mount({
      canManage: false,
      onInstalled,
      renderSheet: (p, _back, ctx) => (
        <button onClick={() => ctx.done({ namespace: 'monitoring', release: p.name })}>{`${ctx.gitops.join(',')} ${ctx.canManage}`}</button>
      ),
    })
    await settle(0)
    await type('grafana')
    await settle()
    fireEvent.click(screen.getByText('grafana'))
    fireEvent.click(screen.getByText('flux false'))
    expect(onInstalled).toHaveBeenCalledWith({ namespace: 'monitoring', release: 'grafana' })
    // Back on the list: reopening the catalog does not show the last sheet.
    expect(screen.queryByText('flux false')).toBeNull()
    expect(screen.getByRole('textbox', { name: 'Search the catalog' })).toBeTruthy()
  })

  it('narrows and takes the title of the deployment status; Close from it starts the next opening on the list', async () => {
    vi.useFakeTimers()
    stub({ [GITOPS]: { body: { rows: [] } }, [SEARCH]: { body: { packages: [pkg()], total: 1 } } })
    const onClose = vi.fn()
    const view = (open: boolean) => (
      <CatalogDialog
        clusterId="c1" open={open} canManage onClose={onClose} onInstalled={() => {}}
        renderSheet={(p, _back, ctx) => (
          <>
            <button onClick={() => ctx.deploying(`Installing ${p.name}`)}>deploy</button>
            <button onClick={() => ctx.deploying(null)}>sheet again</button>
            <button onClick={ctx.close}>status close</button>
          </>
        )}
      />
    )
    const r = renderWithProviders(view(true))
    await type('grafana')
    await settle()
    fireEvent.click(screen.getByText('grafana'))
    const paper = () => screen.getByRole('dialog')
    expect(paper().className).toContain('MuiDialog-paperWidthMd')
    expect(screen.getByText('Install a chart')).toBeTruthy()
    fireEvent.click(screen.getByText('deploy'))
    expect(paper().className).toContain('MuiDialog-paperWidthSm')
    expect(screen.getByText('Installing grafana')).toBeTruthy()
    expect(screen.queryByText('Install a chart')).toBeNull()
    fireEvent.click(screen.getByText('sheet again'))
    expect(paper().className).toContain('MuiDialog-paperWidthMd')
    fireEvent.click(screen.getByText('deploy'))
    fireEvent.click(screen.getByText('status close'))
    expect(onClose).toHaveBeenCalledTimes(1)
    r.rerender(view(false))
    await settle(500)
    r.rerender(view(true))
    expect(screen.getByRole('textbox', { name: 'Search the catalog' })).toBeTruthy()
    expect(screen.getByText('Install a chart')).toBeTruthy()
  })

  it('the close cross of the deployment status also starts the next opening on the list', async () => {
    vi.useFakeTimers()
    stub({ [GITOPS]: { body: { rows: [] } }, [SEARCH]: { body: { packages: [pkg()], total: 1 } } })
    const onClose = vi.fn()
    mount({ onClose, renderSheet: (_p, _back, ctx) => <button onClick={() => ctx.deploying('Installing grafana')}>deploy</button> })
    await type('grafana')
    await settle()
    fireEvent.click(screen.getByText('grafana'))
    fireEvent.click(screen.getByText('deploy'))
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('textbox', { name: 'Search the catalog' })).toBeTruthy()
  })

  it('falls back to a placeholder when no sheet is given', async () => {
    vi.useFakeTimers()
    stub({ [GITOPS]: { body: { rows: [] } }, [SEARCH]: { body: { packages: [pkg()], total: 1 } } })
    mount()
    await type('grafana')
    await settle()
    fireEvent.click(screen.getByText('grafana'))
    expect(screen.getByText('Selected: grafana')).toBeTruthy()
  })

  it('ignores the body of an aborted search once a newer one has answered', async () => {
    vi.useFakeTimers()
    let releaseFirst: () => void = () => {}
    const first = new Promise<void>(res => { releaseFirst = res })
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith(GITOPS)) return { ok: true, status: 200, json: async () => ({ rows: [] }) }
      const q = new URL(url, 'http://x').searchParams.get('q')
      if (q === 'grafana') {
        return { ok: true, status: 200, json: async () => { await first; if (init?.signal?.aborted) throw new Error('aborted'); return { packages: [pkg({ id: 'old', name: 'old-chart' })], total: 1 } } }
      }
      return { ok: true, status: 200, json: async () => ({ packages: [pkg({ id: 'new', name: 'loki' })], total: 1 }) }
    })
    vi.stubGlobal('fetch', fetchMock)
    mount()
    await type('grafana')
    await settle()
    await type('loki')
    await settle()
    expect(screen.getByText('loki')).toBeTruthy()
    await act(async () => { releaseFirst(); await vi.advanceTimersByTimeAsync(0) })
    expect(screen.getByText('loki')).toBeTruthy()
    expect(screen.queryByText('old-chart')).toBeNull()
  })

  it('is titled after the button that opened it: install for a manager, browse for a viewer', async () => {
    stub({ [GITOPS]: { body: { rows: [] } } })
    mount()
    expect(screen.getByRole('heading', { name: 'Install a chart' })).toBeTruthy()
    cleanup()
    stub({ [GITOPS]: { body: { rows: [] } } })
    mount({ canManage: false })
    expect(screen.getByRole('heading', { name: 'Browse the catalog' })).toBeTruthy()
    expect(screen.queryByText('Install a chart')).toBeNull()
  })

  it('does not fetch page 1 of the old text when the search changes on page 2', async () => {
    vi.useFakeTimers()
    const f = stub({ [GITOPS]: { body: { rows: [] } }, [SEARCH]: { body: { packages: [pkg()], total: 45 } } })
    mount()
    await type('grafana')
    await settle()
    fireEvent.click(screen.getByRole('button', { name: /next page/i }))
    await settle(0)
    await type('loki')
    await settle(0)
    expect(calls(f, SEARCH).map(c => String(c[0]))).not.toContain(`${SEARCH}?q=grafana&page=1&x`)
    expect(calls(f, SEARCH)).toHaveLength(2)
    await settle()
    expect(calls(f, SEARCH).map(c => String(c[0]))).toContain(`${SEARCH}?q=loki&page=1`)
  })
})
