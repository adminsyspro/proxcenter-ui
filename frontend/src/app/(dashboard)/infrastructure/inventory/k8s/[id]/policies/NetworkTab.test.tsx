import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, within } from '@testing-library/react'
import { createTheme } from '@mui/material/styles'
import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'
import { isolatingPolicies } from '@/lib/k8s/traffic/policies'
import { isolationPolicy } from '@/lib/k8s/network/isolation'
import type { NetworkView } from '@/lib/k8s/network/view'
import { PoliciesView } from './PoliciesView'
import { NetworkTab } from './NetworkTab'
import { NetworkMatrix } from './NetworkMatrix'
import { CELL_MAX, CELL_MIN, appsText, cellColor, driftColor, fitCellSize, parsePorts, stateColor, writeErrorKey } from './networkUi'

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

const row = (name: string, o: Record<string, unknown> = {}) => ({
  name, labels: {}, project: null, state: 'open', isolation: null, apps: { total: 0, protected: 0 }, policies: [], ...o,
})
function view(o: Partial<NetworkView> = {}): NetworkView {
  return {
    namespaces: [
      row('a1', {
        project: { id: 'p1', name: 'shop', isolation: true }, state: 'isolated', isolation: 'ok', apps: { total: 2, protected: 2 },
        policies: [
          { name: 'proxcenter-project-isolation', kind: 'NetworkPolicy', origin: 'isolation', ingress: true, egress: false, removable: false },
          { name: 'proxcenter-deny-all', kind: 'NetworkPolicy', origin: 'proxcenter', ingress: true, egress: false, removable: true },
          { name: 'team-policy', kind: 'NetworkPolicy', origin: 'external', ingress: true, egress: true, removable: false },
        ],
      }),
      row('a2', { project: { id: 'p1', name: 'shop', isolation: true }, state: 'open', isolation: 'missing', apps: { total: 1, protected: 0 } }),
      row('b', { project: { id: 'p2', name: 'team-b', isolation: false }, apps: null }),
    ] as NetworkView['namespaces'],
    isolating: isolatingPolicies({ networkPolicies: [isolationPolicy('a1', 'shop', ['a1', 'a2', 'kube-system'])] }),
    system: { namespaces: ['kube-system'], ingress: [{ namespace: 'kube-system', workload: 'traefik' }] },
    editable: ['a1', 'a2', 'b'],
    reapply: ['p1'],
    guardedByKyverno: false,
    truncated: false,
    scope: 'cluster',
    ...o,
  }
}

function stub(reply: (url: string, init?: RequestInit) => { status: number; body: unknown } = () => ({ status: 200, body: {} })) {
  const f = vi.fn(async (url: string, init?: RequestInit) => {
    const r = reply(url, init)
    return { ok: r.status < 400, status: r.status, json: async () => r.body }
  })
  vi.stubGlobal('fetch', f)
  return f
}
const calls = (f: ReturnType<typeof stub>, method: string) => f.mock.calls.filter(c => c[1]?.method === method).map(c => ({ url: c[0], body: JSON.parse(String(c[1]!.body ?? 'null')) }))

describe('Network tab: namespaces', () => {
  it('lists each namespace with its project, inbound state, isolation, protected applications and policies', () => {
    renderWithProviders(<NetworkTab clusterId="c1" namespace="" info={view()} onChanged={vi.fn()} />)
    const a1 = screen.getByTestId('network-row-a1')
    expect(within(a1).getByText('shop')).toBeTruthy()
    expect(within(a1).getByText('Isolated')).toBeTruthy()
    expect(within(a1).getByText('Active')).toBeTruthy()
    expect(within(a1).getByText('2/2 · 100 %')).toBeTruthy()
    expect(within(a1).getByText('3')).toBeTruthy()
    expect(within(screen.getByTestId('network-row-a2')).getByText('Missing')).toBeTruthy()
    expect(within(screen.getByTestId('network-row-b')).getByText('Off')).toBeTruthy()
    expect(screen.getByText(/1 namespace no longer has its project's isolation/)).toBeTruthy()
    expect(screen.getByText(/Without Kyverno, an isolation changed or removed/)).toBeTruthy()
  })

  it('filters by the explorer\'s namespace and by the search, and says when nothing is left', () => {
    renderWithProviders(<NetworkTab clusterId="c1" namespace="a2" info={view({ guardedByKyverno: true, truncated: true })} onChanged={vi.fn()} />)
    expect(screen.queryByTestId('network-row-a1')).toBeNull()
    expect(screen.getByTestId('network-row-a2')).toBeTruthy()
    expect(screen.getByText(/keeps anyone else from changing an isolation/)).toBeTruthy()
    expect(screen.getByText(/the view is partial/)).toBeTruthy()
    fireEvent.change(screen.getByRole('textbox', { name: 'Filter namespaces' }), { target: { value: 'zzz' } })
    expect(screen.getByText('No namespace.')).toBeTruthy()
  })

  it('opens a namespace: its policies by origin, its YAML in the explorer, a rule of the tab removed once confirmed', async () => {
    const f = stub()
    const onChanged = vi.fn()
    const onOpen = vi.fn()
    renderWithProviders(<NetworkTab clusterId="c1" namespace="" info={view()} onChanged={onChanged} onOpenResource={onOpen} />)
    fireEvent.click(screen.getByTestId('network-row-a1'))
    const drawer = await screen.findByTestId('network-drawer')
    expect(within(drawer).getByText('Project isolation')).toBeTruthy()
    expect(within(drawer).getByText('External')).toBeTruthy()
    expect(within(drawer).getByText('Ingress · Egress')).toBeTruthy()
    expect(within(drawer).getByText(/only its namespaces and kube-system get in/)).toBeTruthy()
    // Only the tab's own rules are removable: not the isolation, not someone else's.
    expect(within(drawer).getAllByRole('button', { name: /^Remove / })).toHaveLength(1)
    fireEvent.click(within(drawer).getByRole('button', { name: 'Remove proxcenter-deny-all' }))
    expect(screen.getByText(/Rule proxcenter-deny-all is removed from namespace a1/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
    expect(calls(f, 'DELETE')).toEqual([{ url: '/api/v1/k8s/clusters/c1/policies/network', body: { namespace: 'a1', name: 'proxcenter-deny-all' } }])
    // The confirmation's exit transition keeps the drawer aria-hidden for a moment after the DELETE.
    fireEvent.click(await within(drawer).findByRole('button', { name: 'Open its YAML team-policy' }))
    expect(onOpen).toHaveBeenCalledWith('networkpolicy', expect.objectContaining({ name: 'team-policy', namespace: 'a1' }))
  })

  it('says why a removal was refused', async () => {
    stub(() => ({ status: 409, body: { error: 'foreign_policy' } }))
    renderWithProviders(<NetworkTab clusterId="c1" namespace="" info={view()} onChanged={vi.fn()} />)
    fireEvent.click(screen.getByTestId('network-row-a1'))
    fireEvent.click(await screen.findByRole('button', { name: 'Remove proxcenter-deny-all' }))
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }))
    expect(await screen.findByText(/A policy of the same name was written outside ProxCenter/)).toBeTruthy()
  })

  it('reports a drift and writes the project\'s isolation again', async () => {
    const f = stub()
    const onChanged = vi.fn()
    renderWithProviders(<NetworkTab clusterId="c1" namespace="" info={view()} onChanged={onChanged} />)
    fireEvent.click(screen.getByTestId('network-row-a2'))
    expect(await screen.findByText(/isolation policy was removed from this namespace/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Reapply' }))
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
    expect(calls(f, 'POST').map(c => c.url)).toEqual(['/api/v1/k8s/clusters/c1/projects/p1/isolation'])
  })

  it('reads only for a member: no rule to add, no removal, no reapply', async () => {
    renderWithProviders(<NetworkTab clusterId="c1" namespace="" info={view({ editable: [], reapply: [] })} onChanged={vi.fn()} />)
    fireEvent.click(screen.getByTestId('network-row-a2'))
    await screen.findByTestId('network-drawer')
    expect(screen.queryByRole('button', { name: 'Reapply' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add a rule' })).toBeNull()
    expect(screen.getByText('No policy: all traffic gets in.')).toBeTruthy()
    expect(screen.getByTestId('not-editable').textContent).toBe('Your rights do not allow writing a rule in this namespace.')
  })

  it('says why a namespace of Kubernetes or of an installed component takes no rule, and says nothing where one can be added', async () => {
    const info = view({ namespaces: [row('kube-node-lease'), row('b')] as NetworkView['namespaces'], editable: ['b'] })
    renderWithProviders(<NetworkTab clusterId="c1" namespace="" info={info} onChanged={vi.fn()} />)
    fireEvent.click(screen.getByTestId('network-row-kube-node-lease'))
    expect((await screen.findByTestId('not-editable')).textContent).toMatch(/^A namespace of Kubernetes or of a component ProxCenter installs/)
    expect(screen.queryByRole('button', { name: 'Add a rule' })).toBeNull()
    cleanup()
    renderWithProviders(<NetworkTab clusterId="c1" namespace="" info={info} onChanged={vi.fn()} />)
    fireEvent.click(screen.getByTestId('network-row-b'))
    await screen.findByRole('button', { name: 'Add a rule' })
    expect(screen.queryByTestId('not-editable')).toBeNull()
  })
})

describe('Network tab: adding a rule', () => {
  const open = async (namespace = 'a1', info = view()) => {
    renderWithProviders(<NetworkTab clusterId="c1" namespace="" info={info} onChanged={vi.fn()} />)
    fireEvent.click(screen.getByTestId(`network-row-${namespace}`))
    fireEvent.click(await screen.findByRole('button', { name: 'Add a rule' }))
  }

  it('writes deny-all, then addresses with ports, and says why one was refused', async () => {
    const f = stub((_u, init) => (JSON.parse(String(init?.body)).preset === 'cidr' ? { status: 409, body: { error: 'foreign_policy' } } : { status: 201, body: {} }))
    await open()
    expect(screen.getByText('Inbound rule in a1')).toBeTruthy()
    expect(screen.getByTestId('rule-covered').textContent).toMatch(/while the isolation is on, this rule changes nothing/)
    fireEvent.click(screen.getByRole('button', { name: 'Write the rule' }))
    await waitFor(() => expect(calls(f, 'POST')).toEqual([{ url: '/api/v1/k8s/clusters/c1/policies/network', body: { namespace: 'a1', preset: 'deny-all' } }]))
    fireEvent.click(await screen.findByRole('button', { name: 'Add a rule' }))
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Rule' }))
    fireEvent.click(await screen.findByRole('option', { name: 'Addresses and ports' }))
    expect(screen.queryByTestId('rule-covered')).toBeNull()
    expect(screen.getByText(/Any rule isolates the namespace on ingress/)).toBeTruthy()
    const write = screen.getByRole('button', { name: 'Write the rule' }) as HTMLButtonElement
    fireEvent.change(screen.getByRole('textbox', { name: 'Network (CIDR)' }), { target: { value: '10.0.0.0/33' } })
    expect(write.disabled).toBe(true)
    fireEvent.change(screen.getByRole('textbox', { name: 'Network (CIDR)' }), { target: { value: '10.0.0.0/8' } })
    fireEvent.change(screen.getByRole('textbox', { name: 'Ports' }), { target: { value: '80/x' } })
    expect(write.disabled).toBe(true)
    fireEvent.change(screen.getByRole('textbox', { name: 'Ports' }), { target: { value: '443, 53/udp' } })
    fireEvent.click(write)
    expect(await screen.findByText(/A policy of the same name was written outside ProxCenter/)).toBeTruthy()
    expect(calls(f, 'POST')[1].body).toEqual({ namespace: 'a1', preset: 'cidr', cidr: '10.0.0.0/8', ports: [{ port: 443, protocol: 'TCP' }, { port: 53, protocol: 'UDP' }] })
  })

  it('offers "same project" in a project only, "from the ingress" with a controller only', async () => {
    await open('b', view({ namespaces: [row('b')] as NetworkView['namespaces'], system: { namespaces: ['kube-system'], ingress: [] } }))
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Rule' }))
    expect((await screen.findByRole('option', { name: 'Same project' })).getAttribute('aria-disabled')).toBe('true')
    expect(screen.getByRole('option', { name: 'From the ingress' }).getAttribute('aria-disabled')).toBe('true')
    expect(screen.queryByRole('option', { name: /DNS/ })).toBeNull()
    fireEvent.click(screen.getByRole('option', { name: 'Same namespace' }))
    expect(screen.getByText("The namespace's pods reach one another.")).toBeTruthy()
    expect(screen.queryByTestId('rule-covered')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  })

  it('says a rule is covered only while the project isolation is in place', async () => {
    await open('a2')
    expect(screen.queryByTestId('rule-covered')).toBeNull()
    expect(screen.getByText(/Any rule isolates the namespace on ingress/)).toBeTruthy()
  })
})

describe('Network tab: matrix', () => {
  it('goes project by project, each project bracketed under its name over its columns and beside its rows', () => {
    const info = view()
    info.namespaces = [row('free'), ...info.namespaces] as NetworkView['namespaces']
    renderWithProviders(<NetworkTab clusterId="c1" namespace="" info={info} onChanged={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Matrix' }))
    const m = screen.getByTestId('network-matrix')
    expect(within(m).getByTestId('band-col-shop').getAttribute('colspan')).toBe('2')
    expect(within(m).getByTestId('band-row-shop').getAttribute('rowspan')).toBe('2')
    expect(within(m).getByTestId('band-col-team-b').textContent).toBe('team-b')
    expect(within(m).getByTestId('band-row-').textContent).toBe('No project')
    const rows = [...m.querySelectorAll('tbody tr')].map(tr => tr.querySelector('button')?.textContent)
    expect(rows).toEqual(['a1', 'a2', 'b', 'free'])
  })

  it('draws no project bracket when no namespace is in a project', () => {
    renderWithProviders(<NetworkTab clusterId="c1" namespace="" info={view({ namespaces: [row('x'), row('y')] as NetworkView['namespaces'] })} onChanged={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Matrix' }))
    expect(screen.queryByTestId('band-col-')).toBeNull()
    expect(screen.queryByTestId('band-row-')).toBeNull()
  })

  it('draws which namespace reaches which, with a legend of the states present', () => {
    renderWithProviders(<NetworkTab clusterId="c1" namespace="" info={view()} onChanged={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Matrix' }))
    const m = screen.getByTestId('network-matrix')
    expect(within(m).getByLabelText('b → a1 : Denied')).toBeTruthy()
    expect(within(m).getByLabelText('a2 → a1 : Allowed')).toBeTruthy()
    expect(within(m).getByLabelText('a1 → b : Not filtered')).toBeTruthy()
    expect(within(m).queryByText('Partly')).toBeNull()
    fireEvent.mouseEnter(within(m).getByLabelText('b → a1 : Denied'))
  })

  it('grows its cells to the room of the view, and signs them once large enough', () => {
    const size = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000)
    const label = vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(120)
    const head = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(100)
    try {
      renderWithProviders(<NetworkMatrix namespaces={view().namespaces} policies={view().isolating} />)
      const denied = screen.getByLabelText('b → a1 : Denied')
      expect(denied.style.width || getComputedStyle(denied).width).not.toBe('22px')
      expect(denied.querySelector('i.ri-close-line')).toBeTruthy()
      expect(screen.getByLabelText('a2 → a1 : Allowed').querySelector('i.ri-check-line')).toBeTruthy()
      // Nothing filters it: no sign.
      expect(screen.getByLabelText('a1 → b : Not filtered').querySelector('i')).toBeNull()
    } finally {
      size.mockRestore(); label.mockRestore(); head.mockRestore()
    }
  })

  it('opens a cell\'s destination with the reason of its state, a label\'s namespace, by pointer or keyboard', async () => {
    renderWithProviders(<NetworkTab clusterId="c1" namespace="" info={view()} onChanged={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Matrix' }))
    fireEvent.click(screen.getByRole('button', { name: 'b → a1 : Denied' }))
    const reason = await screen.findByTestId('cell-reason')
    expect(within(reason).getByText('From b')).toBeTruthy()
    expect(within(reason).getByText('Denied')).toBeTruthy()
    expect(reason.dataset.tone).toBe('error')
    expect(within(reason).getByText('Filtered on ingress by')).toBeTruthy()
    expect(within(reason).getByText('a1/proxcenter-project-isolation')).toBeTruthy()
    expect(within(reason).getByText('None of these policies lets this namespace in')).toBeTruthy()
    expect(within(screen.getByTestId('network-drawer')).getByText('a1')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByTestId('network-drawer')).toBeNull())
    fireEvent.keyDown(await screen.findByRole('button', { name: 'a2 → a1 : Allowed' }), { key: 'Enter' })
    const allowed = await screen.findByTestId('cell-reason')
    expect(allowed.dataset.tone).toBe('success')
    expect(within(allowed).getByText('Let in by')).toBeTruthy()
    expect(within(allowed).getAllByText('a1/proxcenter-project-isolation')).toHaveLength(2)
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByTestId('network-drawer')).toBeNull())
    fireEvent.keyDown(await screen.findByRole('button', { name: 'a1 → b : Not filtered' }), { key: 'x' })
    expect(screen.queryByTestId('network-drawer')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'a1 → b : Not filtered' }))
    const open = await screen.findByTestId('cell-reason')
    expect(open.dataset.tone).toBe('neutral')
    expect(within(open).getByText(/No policy filters what comes into this namespace/)).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(screen.queryByTestId('network-drawer')).toBeNull())
    // A label opens its namespace, without a reason.
    fireEvent.click((await screen.findAllByRole('button', { name: 'a2' }))[0])
    expect(await screen.findByTestId('network-drawer')).toBeTruthy()
    expect(screen.queryByTestId('cell-reason')).toBeNull()
  })

  it('tells a partial way in, in its own colour', async () => {
    const isolating = isolatingPolicies({ networkPolicies: [{ metadata: { name: 'web', namespace: 'a1' }, spec: { podSelector: {}, policyTypes: ['Ingress'], ingress: [{ ports: [{ port: 80 }] }] } }] })
    renderWithProviders(<NetworkTab clusterId="c1" namespace="" info={view({ isolating })} onChanged={vi.fn()} />)
    fireEvent.click(screen.getByRole('button', { name: 'Matrix' }))
    fireEvent.click(screen.getByRole('button', { name: 'b → a1 : Partly' }))
    const reason = await screen.findByTestId('cell-reason')
    expect(reason.dataset.tone).toBe('info')
    expect(within(reason).getByText('a1/web (partly)')).toBeTruthy()
  })

  it('pages past 30 namespaces, rows and columns apart', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({ name: `ns-${String(i).padStart(2, '0')}`, labels: {} }))
    renderWithProviders(<NetworkMatrix namespaces={many} policies={[]} />)
    expect(screen.getByText('Sources 1-30 of 40')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Next Sources' }))
    expect(screen.getByText('Sources 31-40 of 40')).toBeTruthy()
    expect(screen.getByLabelText('ns-39 → ns-00 : Not filtered')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Next Destinations' }))
    expect(screen.getByLabelText('ns-39 → ns-39 : Not filtered')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Previous Sources' }))
    expect(screen.getByText('Sources 1-30 of 40')).toBeTruthy()
  })
})

describe('Policies view without Kyverno', () => {
  it('shows the network alone, read when it opens, with no tab bar', async () => {
    const f = stub(() => ({ status: 200, body: view() }))
    renderWithProviders(<PoliciesView kyverno={false} clusterId="c1" namespace="" clusterWide namespaces={[]} />)
    expect(await screen.findByTestId('network-tab')).toBeTruthy()
    expect(screen.queryByRole('tablist')).toBeNull()
    expect(f.mock.calls.map(c => String(c[0]))).toEqual(['/api/v1/k8s/clusters/c1/policies/network'])
  })

  it('says when the network cannot be read', async () => {
    stub(() => ({ status: 403, body: { error: 'forbidden' } }))
    renderWithProviders(<PoliciesView kyverno={false} clusterId="c1" namespace="" clusterWide={false} namespaces={[]} />)
    expect(await screen.findByRole('alert')).toBeTruthy()
  })

  it('opens the Network tab beside Kyverno\'s', async () => {
    const f = stub((url) => {
      if (url.endsWith('/violations')) return { status: 200, body: { violations: [], truncated: false, readAt: 'now', scope: 'projects' } }
      return { status: 200, body: view() }
    })
    renderWithProviders(<PoliciesView kyverno clusterId="c1" namespace="" clusterWide={false} namespaces={[]} />)
    fireEvent.click(await screen.findByRole('tab', { name: 'Network' }))
    expect(await screen.findByTestId('network-tab')).toBeTruthy()
    expect(f.mock.calls.map(c => String(c[0]))).toContain('/api/v1/k8s/clusters/c1/policies/network')
  })
})

describe('networkUi', () => {
  it('reads ports, maps codes, words the protected applications and colours the cells', () => {
    expect(parsePorts('')).toEqual([])
    expect(parsePorts('443 8443/TCP; 53/udp')).toEqual([{ port: 443, protocol: 'TCP' }, { port: 8443, protocol: 'TCP' }, { port: 53, protocol: 'UDP' }])
    expect(parsePorts('0')).toBeNull()
    expect(parsePorts('70000')).toBeNull()
    expect(parsePorts('http')).toBeNull()
    expect(writeErrorKey('not_in_project')).toBe('not_in_project')
    expect(writeErrorKey('weird')).toBe('generic')
    expect(appsText(null)).toBe('-')
    expect(appsText({ total: 3, protected: 1 })).toBe('1/3 · 33 %')
    expect(stateColor('isolated')).toBe('success')
    expect(stateColor('partial')).toBe('info')
    expect(stateColor('open')).toBe('default')
    expect(driftColor('ok')).toBe('success')
    expect(driftColor('changed')).toBe('error')
    const theme = createTheme()
    expect(new Set((['allowed', 'denied', 'partial', 'unknown', 'unfiltered'] as const).map(c => cellColor(theme, c))).size).toBe(5)
    expect(cellColor(theme, 'unfiltered')).toBe('transparent')
  })

  it('sizes the cells to fill the room, within bounds', () => {
    const room = { width: 1000, height: 800, labelWidth: 200, headerHeight: 150 }
    // 13 namespaces: (1000 - 200) / 13 - 2 = 59 wide, (800 - 150) / 13 - 2 = 48 high.
    expect(fitCellSize(room, 13, 13)).toEqual({ width: 59, height: 48 })
    expect(fitCellSize(room, 2, 2)).toEqual(CELL_MAX)
    // 30 namespaces: 24 wide, the height held at its minimum.
    expect(fitCellSize(room, 30, 30)).toEqual({ width: 24, height: CELL_MIN })
    expect(fitCellSize({ ...room, height: 0 }, 5, 5)).toEqual({ width: 96, height: CELL_MIN })
    expect(fitCellSize({ ...room, width: 0 }, 5, 5)).toEqual({ width: CELL_MIN, height: CELL_MIN })
    expect(fitCellSize(room, 0, 0)).toEqual({ width: CELL_MIN, height: CELL_MIN })
  })
})
