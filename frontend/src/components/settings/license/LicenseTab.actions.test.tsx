/**
 * The license tab actions and their failures: activate / deactivate a key,
 * the offline request, the identity reset, the connection errors, and on a
 * multi-license orchestrator the import, removal and cluster mapping of the
 * additional licenses.
 */
import * as React from 'react'

import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThemeProvider, createTheme } from '@mui/material/styles'

const t = (key: string, values?: object) => key + (values && Object.keys(values).length ? ` ${JSON.stringify(values)}` : '')
const refreshContext = vi.fn()

interface ActionResultMock {
  success: boolean
  error?: string
  code?: string
}

const ok = (): ActionResultMock => ({ success: true })

function makeManagement() {
  return {
    licenseStatus: null as Record<string, unknown> | null,
    loading: false,
    activating: false,
    error: null as string | null,
    success: null as string | null,
    setError: vi.fn(),
    setSuccess: vi.fn(),
    loadLicenseStatus: vi.fn(),
    refreshLicenseStatus: vi.fn(),
    handleActivate: vi.fn(async (_key: string) => ok()),
    handleDeactivate: vi.fn(async () => ok()),
    downloadLicenseRequest: vi.fn(async () => ok()),
    resetInstallIdentity: vi.fn(async () => ok()),
    startConnection: vi.fn(async () => ok()),
    cancelConnection: vi.fn(async () => ok()),
    checkinNow: vi.fn(async () => ok()),
  }
}

let management = makeManagement()

vi.mock('next-intl', () => ({ useTranslations: () => t, useLocale: () => 'en' }))
vi.mock('@/contexts/LicenseContext', () => ({ useLicense: () => ({ refresh: refreshContext }) }))
vi.mock('@/hooks/useLicenseManagement', () => ({ useLicenseManagement: () => management }))
vi.mock('@components/layout/shared/Logo', () => ({ LogoIcon: () => null }))

import LicenseTab from './LicenseTab'

const NOW = Date.parse('2030-01-01T00:00:00Z')
const DAY = 24 * 60 * 60 * 1000
const at = (days: number) => new Date(NOW + days * DAY).toISOString()

const connected = {
  available: true, status: 'connected', portal_url: 'https://proxcenter.io', instance_name: 'Lab A', customer_name: 'Lab SAS',
  last_ok_at: at(-0.01), next_checkin_at: at(1), lease_until: at(30), held: [{ license_id: 'P1', kind: 'edition', lease_until: at(30) }],
}

const licensedStatus = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  licensed: true, edition: 'enterprise', license_id: 'P1', customer: { company: 'Lab SAS' }, binding: 'connected',
  limits: { max_nodes: 8 }, node_status: { current_nodes: 6, max_nodes: 8 }, expires_at: at(365), options: [],
  install: { fingerprint: 'fp-here', can_sign: true }, connection: connected,
  ...over,
})

const community = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  licensed: false, edition: 'community', install: { fingerprint: 'fp-here', can_sign: true }, connection: { available: true, status: 'none' },
  ...over,
})

interface FakeResponse {
  ok: boolean
  status: number
  json: () => Promise<unknown>
}

interface FetchCall {
  url: string
  method: string
  body: unknown
}

type Route = (call: FetchCall) => FakeResponse | Promise<FakeResponse>

const answer = (body: unknown, status = 200): FakeResponse => ({ ok: status < 400, status, json: async () => body })

let calls: FetchCall[] = []
let multiLicense = false
let importsPayload: Array<Record<string, unknown>> = []

function stubFetch(routes: Record<string, Route> = {}) {
  calls = []
  vi.stubGlobal('fetch', vi.fn(async (input: string, init?: RequestInit) => {
    const call: FetchCall = { url: input, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : null }
    calls.push(call)
    const route = routes[`${call.method} ${call.url}`]
    if (route) return route(call)
    if (call.url === '/api/v1/license/imports') return answer({ imports: importsPayload }, multiLicense ? 200 : 404)

    return answer({ data: [] })
  }))
}

const callsTo = (method: string, prefix: string) => calls.filter(c => c.method === method && c.url.startsWith(prefix))

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true })
  vi.setSystemTime(NOW)
  multiLicense = false
  importsPayload = []
  refreshContext.mockReset()
  management = makeManagement()
  management.licenseStatus = licensedStatus()
  stubFetch()
})

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

const mountTab = async () => {
  let view!: ReturnType<typeof render>

  await act(async () => { view = render(React.createElement(LicenseTab)) })

  return view
}

const button = (name: string) => screen.getByRole('button', { name })
const dialog = () => screen.getByRole('dialog')
const click = (el: HTMLElement) => act(async () => { fireEvent.click(el) })
const settle = () => act(async () => { vi.advanceTimersByTime(1000) })

const escape = async () => {
  await act(async () => { fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' }) })
  await settle()
  expect(screen.queryByRole('dialog')).toBeNull()
}

describe('LicenseTab key activation and deactivation', () => {
  it('activates a key from the header, clears it and closes the dialog', async () => {
    await mountTab()

    await click(button('settings.licenseTab.advanced.activateKey'))
    fireEvent.change(within(dialog()).getByRole('textbox'), { target: { value: 'KEY-1' } })
    await click(within(dialog()).getByRole('button', { name: 'settings.activateLicense' }))

    expect(management.handleActivate).toHaveBeenCalledWith('KEY-1')
    expect(management.setSuccess).toHaveBeenCalledWith('settings.licenseActivated')
    await settle()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('shows the reason of a refused activation, or the generic one', async () => {
    await mountTab()
    await click(button('settings.licenseTab.advanced.activateKey'))
    fireEvent.change(within(dialog()).getByRole('textbox'), { target: { value: 'KEY-1' } })

    management.handleActivate.mockResolvedValueOnce({ success: false, error: 'Signature invalid' })
    await click(within(dialog()).getByRole('button', { name: 'settings.activateLicense' }))
    expect(management.setError).toHaveBeenLastCalledWith('Signature invalid')

    management.handleActivate.mockResolvedValueOnce({ success: false })
    await click(within(dialog()).getByRole('button', { name: 'settings.activateLicense' }))
    expect(management.setError).toHaveBeenLastCalledWith('settings.activationFailed')
  })

  it('shows the progress label while a key is being activated', async () => {
    const view = await mountTab()

    await click(button('settings.licenseTab.advanced.activateKey'))
    management.activating = true
    await act(async () => { view.rerender(React.createElement(LicenseTab)) })
    expect(within(dialog()).getByRole('button', { name: 'settings.activating' })).not.toBeNull()
  })

  it('closes the key dialog on cancel without activating', async () => {
    await mountTab()

    await click(button('settings.licenseTab.advanced.activateKey'))
    await click(within(dialog()).getByRole('button', { name: 'common.cancel' }))
    await settle()

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(management.handleActivate).not.toHaveBeenCalled()
  })

  it('deactivates the license after confirmation, and reports a failure', async () => {
    await mountTab()

    await click(button('settings.deactivateLicense'))
    await click(within(dialog()).getByRole('button', { name: 'common.cancel' }))
    await settle()
    expect(management.handleDeactivate).not.toHaveBeenCalled()

    await click(button('settings.deactivateLicense'))
    await click(within(dialog()).getByRole('button', { name: 'settings.deactivateLicense' }))
    expect(management.setSuccess).toHaveBeenCalledWith('settings.licenseDeactivated')
    await settle()

    management.handleDeactivate.mockResolvedValueOnce({ success: false, error: 'Locked' })
    await click(button('settings.deactivateLicense'))
    await click(within(dialog()).getByRole('button', { name: 'settings.deactivateLicense' }))
    expect(management.setError).toHaveBeenLastCalledWith('Locked')
    await settle()

    management.handleDeactivate.mockResolvedValueOnce({ success: false })
    await click(button('settings.deactivateLicense'))
    await click(within(dialog()).getByRole('button', { name: 'settings.deactivateLicense' }))
    expect(management.setError).toHaveBeenLastCalledWith('settings.deactivationFailed')
  })

  it('shows the error and success messages the hook holds', async () => {
    management.error = 'Hook error'
    management.success = 'Hook success'
    await mountTab()

    expect(screen.getByText('Hook error')).not.toBeNull()
    expect(screen.getByText('Hook success')).not.toBeNull()
  })

  it('renders a progress bar while the status loads', async () => {
    management.loading = true
    await mountTab()

    expect(screen.getByRole('progressbar')).not.toBeNull()
  })
})

describe('LicenseTab dialogs close with Escape', () => {
  it('closes the key, deactivate, reset identity and disconnect dialogs', async () => {
    management.licenseStatus = licensedStatus({ install: { fingerprint: 'fp-here', can_sign: false } })
    await mountTab()

    for (const name of [
      'settings.licenseTab.advanced.activateKey',
      'settings.deactivateLicense',
      'settings.licenseResetIdentity',
      'settings.licenseConnectionDisconnect',
    ]) {
      await click(button(name))
      await escape()
    }
    expect(management.handleDeactivate).not.toHaveBeenCalled()
    expect(management.cancelConnection).not.toHaveBeenCalled()
  })

  it('closes the offline steps', async () => {
    management.licenseStatus = community()
    await mountTab()

    await click(button('settings.licenseTab.summary.noInternet'))
    await escape()
    expect(management.downloadLicenseRequest).not.toHaveBeenCalled()
  })
})

describe('LicenseTab offline request and identity', () => {
  it.each([
    [{ success: false, code: 'IDENTITY_SIGNING_UNAVAILABLE' }, 'settings.licenseSigningUnavailable'],
    [{ success: false, error: 'Disk full' }, 'Disk full'],
    [{ success: false }, 'settings.licenseRequestFailed'],
  ])('reports a refused request file download (%o)', async (result, message) => {
    management.licenseStatus = licensedStatus({ binding: 'install', connection: null })
    management.downloadLicenseRequest.mockResolvedValueOnce(result)
    await mountTab()

    await click(button('settings.licenseGenerateRequest'))
    expect(management.setError).toHaveBeenLastCalledWith(message)
  })

  it('resets the install identity after confirmation and refreshes the gates', async () => {
    management.licenseStatus = licensedStatus({ install: { fingerprint: 'fp-here', can_sign: false } })
    await mountTab()

    await click(button('settings.licenseResetIdentity'))
    await click(within(dialog()).getByRole('button', { name: 'common.cancel' }))
    await settle()
    expect(management.resetInstallIdentity).not.toHaveBeenCalled()

    await click(button('settings.licenseResetIdentity'))
    await click(within(dialog()).getByRole('button', { name: 'settings.licenseResetIdentity' }))
    expect(management.setSuccess).toHaveBeenCalledWith('settings.licenseIdentityReset')
    expect(refreshContext).toHaveBeenCalledTimes(1)
  })

  it.each([
    [{ success: false, error: 'Key store locked' }, 'Key store locked'],
    [{ success: false }, 'settings.licenseIdentityResetFailed'],
  ])('reports a refused identity reset (%o)', async (result, message) => {
    management.licenseStatus = licensedStatus({ install: { fingerprint: 'fp-here', can_sign: false } })
    management.resetInstallIdentity.mockResolvedValueOnce(result)
    await mountTab()

    await click(button('settings.licenseResetIdentity'))
    await click(within(dialog()).getByRole('button', { name: 'settings.licenseResetIdentity' }))
    expect(management.setError).toHaveBeenLastCalledWith(message)
    expect(refreshContext).not.toHaveBeenCalled()
  })

  it('keeps the offline download disabled while the install cannot sign', async () => {
    management.licenseStatus = community({ install: { fingerprint: 'fp-here', can_sign: false } })
    await mountTab()

    await click(button('settings.licenseTab.summary.noInternet'))
    const download = within(dialog()).getByRole('button', { name: 'settings.licenseTab.offline.download' }) as HTMLButtonElement
    expect(download.disabled).toBe(true)
  })

  it('clears a refused activation once another key is typed', async () => {
    management.licenseStatus = community()
    management.handleActivate.mockResolvedValueOnce({ success: false, code: 'LICENSE_BINDING_MISMATCH' })
    const { container } = await mountTab()

    await click(button('settings.licenseTab.summary.haveKey'))
    fireEvent.change(within(dialog()).getByRole('textbox'), { target: { value: 'KEY' } })
    await click(within(dialog()).getByRole('button', { name: 'settings.activateLicense' }))
    await settle()
    expect(container.textContent).toContain('settings.licenseTab.alerts.binding.title')

    await click(button('settings.licenseTab.summary.haveKey'))
    fireEvent.change(within(dialog()).getByRole('textbox'), { target: { value: 'KEY-2' } })
    expect(container.textContent).not.toContain('settings.licenseTab.alerts.binding.title')
  })

  it('shows both fingerprints of a stored license bound to another server', async () => {
    management.licenseStatus = licensedStatus({ binding_error: 'bound elsewhere', bound_fingerprint: 'fp-there', connection: null })
    const { container } = await mountTab()

    expect(container.textContent).toContain('fp-there')
    expect(container.textContent).toContain('fp-here')
  })
})

describe('LicenseTab connection errors', () => {
  it.each([
    [{ success: false, code: 'PORTAL_UNREACHABLE' }, 'settings.licenseConnectionFailed'],
    [{ success: false, error: 'Rate limited' }, 'Rate limited'],
    [{ success: false }, 'settings.licenseConnectionFailed'],
  ])('reports a refused connection (%o)', async (result, message) => {
    management.licenseStatus = community()
    management.startConnection.mockResolvedValueOnce(result)
    await mountTab()

    await click(button('settings.licenseTab.summary.connect'))
    expect(management.setError).toHaveBeenLastCalledWith(message)
  })

  it('starts a connection without a success message', async () => {
    management.licenseStatus = community()
    await mountTab()

    await click(button('settings.licenseTab.summary.connect'))
    expect(management.startConnection).toHaveBeenCalledTimes(1)
    expect(management.setSuccess).not.toHaveBeenCalledWith(expect.any(String))
  })

  it('keeps the connection when the disconnect dialog is cancelled', async () => {
    await mountTab()

    await click(button('settings.licenseConnectionDisconnect'))
    await click(within(dialog()).getByRole('button', { name: 'common.cancel' }))
    await settle()

    expect(management.cancelConnection).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).toBeNull()
  })
})

describe('LicenseTab additional licenses', () => {
  const conns = [
    { id: 'c-a', name: 'Cluster A', type: 'pve', tenantId: 't_acme', hosts: [{}, {}] },
    { id: 'c-b', name: 'Cluster B', type: 'pve', tenantId: 'default', hosts: [{}] },
    { id: 'c-c', name: 'Cluster C', type: 'pve', tenantId: 'default' },
    { id: 'v-1', name: 'vCenter', type: 'vmware', tenantId: 'default' },
  ]

  const imports = [
    { id: 'imp-a', license_id: 'I1', edition: 'enterprise', max_nodes: 12, expires_at: at(200), state: 'active', connection_ids: ['c-a'], customer: 'Acme' },
    { id: 'imp-b', license_id: 'I2', edition: 'enterprise', max_nodes: 4, expires_at: at(200), state: 'active', connection_ids: ['c-b'], customer: 'Globex' },
    { id: 'opt-1', license_id: 'O1', type: 'option', capabilities: ['control_plane_ha'], expires_at: at(300), state: 'active', connection_ids: [] },
  ]

  const baseRoutes: Record<string, Route> = {
    'GET /api/v1/connections': () => answer({ data: conns }),
    'GET /api/v1/tenants': () => answer({ data: [{ id: 't_acme', name: 'Acme Corp' }] }),
  }

  const mountMulti = async (routes: Record<string, Route> = {}) => {
    stubFetch({ ...baseRoutes, ...routes })
    const view = await mountTab()
    await act(async () => { await Promise.resolve() })

    return view
  }

  const rowOf = (text: string) => screen.getAllByRole('row').find(r => r.textContent?.includes(text)) as HTMLElement

  beforeEach(() => {
    multiLicense = true
    importsPayload = imports
    management.licenseStatus = licensedStatus({
      node_status: {
        current_nodes: 16, max_nodes: 24, excluded: [],
        per_license: [
          { license_id: 'P1', max_nodes: 8, used_nodes: 6, is_primary: true },
          { license_id: 'I1', max_nodes: 12, used_nodes: 10, connections: ['c-a'] },
        ],
      },
    })
  })

  it('names the tenant of each additional license, only the PVE clusters counted', async () => {
    const { container } = await mountMulti()

    await waitFor(() => expect(container.textContent).toContain('Acme Corp · 10 / 12'))
    expect(rowOf('Acme').textContent).toContain('Cluster A')
  })

  it('keeps the tab when the connections and tenants cannot be read', async () => {
    const { container } = await mountMulti({
      'GET /api/v1/connections': () => answer({}, 500),
      'GET /api/v1/tenants': () => answer({}, 500),
    })

    await waitFor(() => expect(container.textContent).toContain('default · 10 / 12'))
    expect(rowOf('Acme').textContent).toContain('c-a')
  })

  it('treats a multi-license answer without a list as no import', async () => {
    importsPayload = []
    stubFetch({ ...baseRoutes, 'GET /api/v1/license/imports': () => answer(null) })
    await mountTab()

    expect(screen.queryAllByRole('row')).toHaveLength(0)
    expect(button('settings.licenseTab.licenses.import')).not.toBeNull()
  })

  it('falls back to single-license when the imports route cannot be reached', async () => {
    stubFetch({
      'GET /api/v1/license/imports': () => {
        throw new Error('down')
      },
    })
    await mountTab()

    expect(screen.queryByRole('button', { name: 'settings.licenseTab.licenses.import' })).toBeNull()
  })

  it('imports a license for one cluster with the pasted key cleaned up', async () => {
    await mountMulti({ 'POST /api/v1/license/import': () => answer({ id: 'imp-c' }) })

    await click(button('settings.licenseTab.licenses.import'))
    fireEvent.change(within(dialog()).getByRole('textbox'), { target: { value: '  LINE-1   \nLINE-2  \n' } })
    fireEvent.mouseDown(within(dialog()).getByRole('combobox'))
    const listbox = await screen.findByRole('listbox')
    expect(within(listbox).getAllByRole('option').map(o => o.textContent)).toEqual([
      'settings.licenseImportConnNone', 'Cluster A', 'Cluster B', 'Cluster C',
    ])
    await click(within(listbox).getByText('Cluster B'))
    await click(within(dialog()).getByRole('button', { name: 'settings.licenseImportSubmit' }))

    expect(callsTo('POST', '/api/v1/license/import')[0].body).toEqual({ license: 'LINE-1\nLINE-2', connection_id: 'c-b' })
    expect(management.setSuccess).toHaveBeenCalledWith('settings.licenseImportSuccess')
    expect(management.loadLicenseStatus).toHaveBeenCalled()
  })

  it.each([
    ['the route error', () => answer({ error: 'Already imported' }, 409), 'Already imported'],
    ['the generic error for a bare refusal', () => ({ ok: false, status: 500, json: async () => { throw new Error('not json') } }), 'settings.licenseImportFailed'],
    ['the generic error for a non-Error failure', () => { const notAnError: unknown = 'down'; throw notAnError }, 'settings.licenseImportFailed'],
  ] as Array<[string, Route, string]>)('reports a refused import with %s', async (_label, route, message) => {
    await mountMulti({ 'POST /api/v1/license/import': route })

    await click(button('settings.licenseTab.licenses.import'))
    fireEvent.change(within(dialog()).getByRole('textbox'), { target: { value: 'KEY' } })
    await click(within(dialog()).getByRole('button', { name: 'settings.licenseImportSubmit' }))

    expect(management.setError).toHaveBeenLastCalledWith(message)
    expect(screen.getByRole('dialog')).not.toBeNull()
  })

  it('closes the import dialog on cancel', async () => {
    await mountMulti()

    await click(button('settings.licenseTab.licenses.import'))
    await click(within(dialog()).getByRole('button', { name: 'common.cancel' }))
    await settle()

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(callsTo('POST', '/api/v1/license/import')).toHaveLength(0)
  })

  it('removes an import after confirmation', async () => {
    await mountMulti({ 'DELETE /api/v1/license/import/imp-a': () => answer({ success: true }) })

    await click(within(rowOf('Acme')).getByRole('button', { name: 'settings.licenseRemoveImport' }))
    expect(dialog().textContent).toContain('settings.licenseRemoveConfirm')
    await click(within(dialog()).getByRole('button', { name: 'settings.licenseRemoveImport' }))

    expect(callsTo('DELETE', '/api/v1/license/import/imp-a')).toHaveLength(1)
    expect(management.setSuccess).toHaveBeenCalledWith('settings.licenseRemoveSuccess')
  })

  it('names the features an option removal takes away, and cancels', async () => {
    await mountMulti()

    const optionRow = screen.getAllByRole('row').find(r => r.querySelector('.ri-shield-check-line')) as HTMLElement
    await click(within(optionRow).getByRole('button', { name: 'settings.licenseRemoveImport' }))
    expect(dialog().textContent).toContain('settings.licenseRemoveOptionConfirm')
    await click(within(dialog()).getByRole('button', { name: 'common.cancel' }))
    await settle()

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(callsTo('DELETE', '/api/v1/license/import/')).toHaveLength(0)
  })

  it.each([
    ['the route error', () => answer({ error: 'In use' }, 409), 'In use'],
    ['the generic error', () => answer({}, 500), 'settings.licenseRemoveFailed'],
    ['the generic error for a non-Error failure', () => { const notAnError: unknown = 'down'; throw notAnError }, 'settings.licenseRemoveFailed'],
  ] as Array<[string, Route, string]>)('reports a refused removal with %s', async (_label, route, message) => {
    await mountMulti({ 'DELETE /api/v1/license/import/imp-a': route })

    await click(within(rowOf('Acme')).getByRole('button', { name: 'settings.licenseRemoveImport' }))
    await click(within(dialog()).getByRole('button', { name: 'settings.licenseRemoveImport' }))

    expect(management.setError).toHaveBeenLastCalledWith(message)
  })

  it('deactivates the primary from its row in the list', async () => {
    await mountMulti()

    const primaryRow = screen.getAllByRole('row')[1]
    await click(within(primaryRow).getByRole('button', { name: 'settings.deactivateLicense' }))
    await click(within(dialog()).getByRole('button', { name: 'settings.deactivateLicense' }))

    expect(management.handleDeactivate).toHaveBeenCalledTimes(1)
  })

  it('maps an import to clusters, the one another import covers locked', async () => {
    await mountMulti({ 'PUT /api/v1/license/import/imp-a': () => answer({ success: true }) })

    await click(within(rowOf('Acme')).getByRole('button', { name: 'settings.licenseEditMapping' }))
    const boxes = within(dialog()).getAllByRole('checkbox') as HTMLInputElement[]
    expect(boxes).toHaveLength(3)
    expect(boxes[0].checked).toBe(true)
    expect(boxes[1].disabled).toBe(true)
    expect(dialog().textContent).toContain('Cluster B (settings.licenseConnCoveredByOther)')

    fireEvent.click(boxes[0])
    fireEvent.click(boxes[2])
    await click(within(dialog()).getByRole('button', { name: 'settings.licenseMappingSave' }))

    expect(callsTo('PUT', '/api/v1/license/import/imp-a')[0].body).toEqual({ connection_ids: ['c-c'] })
    expect(management.setSuccess).toHaveBeenCalledWith('settings.licenseMappingSuccess')
  })

  it.each([
    ['the route error', () => answer({ error: 'Cluster taken' }, 409), 'Cluster taken'],
    ['the generic error', () => answer({}, 500), 'settings.licenseMappingFailed'],
    ['the generic error for a non-Error failure', () => { const notAnError: unknown = 'down'; throw notAnError }, 'settings.licenseMappingFailed'],
  ] as Array<[string, Route, string]>)('reports a refused mapping with %s', async (_label, route, message) => {
    await mountMulti({ 'PUT /api/v1/license/import/imp-a': route })

    await click(within(rowOf('Acme')).getByRole('button', { name: 'settings.licenseEditMapping' }))
    await click(within(dialog()).getByRole('button', { name: 'settings.licenseMappingSave' }))

    expect(management.setError).toHaveBeenLastCalledWith(message)
  })

  it('closes the mapping dialog on cancel', async () => {
    await mountMulti()

    await click(within(rowOf('Acme')).getByRole('button', { name: 'settings.licenseEditMapping' }))
    await click(within(dialog()).getByRole('button', { name: 'common.cancel' }))
    await settle()

    expect(screen.queryByRole('dialog')).toBeNull()
    expect(callsTo('PUT', '/api/v1/license/import/')).toHaveLength(0)
  })

  it('closes the import, removal, mapping and exclusion dialogs with Escape', async () => {
    await mountMulti()

    await click(button('settings.licenseTab.licenses.import'))
    await escape()
    await click(within(rowOf('Acme')).getByRole('button', { name: 'settings.licenseRemoveImport' }))
    await escape()
    await click(within(rowOf('Acme')).getByRole('button', { name: 'settings.licenseEditMapping' }))
    await escape()
    await click(button('settings.licenseTab.excluded.exclude'))
    await escape()

    expect(calls.filter(c => c.method !== 'GET')).toHaveLength(0)
  })

  it('sends a removal once even when confirmed twice during the closing animation', async () => {
    await mountMulti({ 'DELETE /api/v1/license/import/imp-a': () => answer({ success: true }) })

    await click(within(rowOf('Acme')).getByRole('button', { name: 'settings.licenseRemoveImport' }))
    const confirm = within(dialog()).getByRole('button', { name: 'settings.licenseRemoveImport' })
    await click(confirm)
    await click(confirm)

    expect(callsTo('DELETE', '/api/v1/license/import/imp-a')).toHaveLength(1)
  })

  it('saves a mapping once even when saved twice during the closing animation', async () => {
    await mountMulti({ 'PUT /api/v1/license/import/imp-a': () => answer({ success: true }) })

    await click(within(rowOf('Acme')).getByRole('button', { name: 'settings.licenseEditMapping' }))
    const save = within(dialog()).getByRole('button', { name: 'settings.licenseMappingSave' })
    await click(save)
    await click(save)

    expect(callsTo('PUT', '/api/v1/license/import/imp-a')).toHaveLength(1)
  })

  it('draws the cluster pickers with the dark Proxmox logo in dark mode', async () => {
    stubFetch(baseRoutes)
    await act(async () => {
      render(
        <ThemeProvider theme={createTheme({ palette: { mode: 'dark' } })}>
          <LicenseTab />
        </ThemeProvider>,
      )
    })
    await act(async () => { await Promise.resolve() })

    await click(within(rowOf('Acme')).getByRole('button', { name: 'settings.licenseEditMapping' }))
    expect(dialog().querySelectorAll('img[src="/images/proxmox-logo-dark.svg"]')).toHaveLength(2)
    await escape()

    await click(button('settings.licenseTab.excluded.exclude'))
    expect(dialog().querySelectorAll('img[src="/images/proxmox-logo-dark.svg"]')).toHaveLength(2)
    await escape()

    await click(button('settings.licenseTab.licenses.import'))
    fireEvent.mouseDown(within(dialog()).getByRole('combobox'))
    const listbox = await screen.findByRole('listbox')
    expect(listbox.querySelectorAll('img[src="/images/proxmox-logo-dark.svg"]')).toHaveLength(2)
  })

  it('says every cluster is already outside the license', async () => {
    management.licenseStatus = licensedStatus({
      node_status: {
        current_nodes: 0, max_nodes: 8,
        excluded: [{ connection_id: 'c-a', nodes: 2 }, { connection_id: 'c-b', nodes: 1 }, { connection_id: 'c-c', nodes: 1 }],
        per_license: [],
      },
    })
    await mountMulti()

    await click(button('settings.licenseTab.excluded.exclude'))
    expect(dialog().textContent).toContain('settings.licenseTab.excluded.allExcluded')
    await click(within(dialog()).getByRole('button', { name: 'common.close' }))
    await settle()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it.each([
    ['the generic error', () => answer({}, 500), 'settings.licenseTab.excluded.failed'],
    ['the generic error for a non-Error failure', () => { const notAnError: unknown = 'down'; throw notAnError }, 'settings.licenseTab.excluded.failed'],
  ] as Array<[string, Route, string]>)('reports a refused exclusion with %s', async (_label, route, message) => {
    await mountMulti({ 'PUT /api/v1/license/exclusions/c-c': route })

    await click(button('settings.licenseTab.excluded.exclude'))
    const excludeButtons = within(dialog()).getAllByRole('button', { name: 'settings.licenseTab.excluded.excludeOne' })
    await click(excludeButtons[2])

    expect(management.setError).toHaveBeenLastCalledWith(message)
  })
})
