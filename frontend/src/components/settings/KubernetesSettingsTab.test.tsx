import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'

import KubernetesSettingsTab from './KubernetesSettingsTab'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const settings = (over: Record<string, number> = {}) => ({
  settings: { parallelism: 2, applyTimeoutMinutes: 60, destroyTimeoutMinutes: 30, ...over },
  defaults: { parallelism: 2, applyTimeoutMinutes: 60, destroyTimeoutMinutes: 30 },
  min: { parallelism: 1, applyTimeoutMinutes: 15, destroyTimeoutMinutes: 10 },
  max: { parallelism: 5, applyTimeoutMinutes: 240, destroyTimeoutMinutes: 120 },
})

const MONITORING = { enabled: true, intervalMinutes: 2, alertsEnabled: true, minSeverity: 'warning', waitMinutes: 10, certWarnDays: 30, certCritDays: 7 }

function stub(put: { status: number; body: unknown } = { status: 200, body: settings({ parallelism: 3, applyTimeoutMinutes: 90 }) }, get: { status: number; body: unknown } = { status: 200, body: settings() }, monitoringStatus = 200) {
  const answer = (r: { status: number; body: unknown }) => ({ ok: r.status < 400, status: r.status, json: async () => r.body })
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url.includes('pod-access')) return answer({ status: 200, body: { enabled: init?.method === 'PUT' ? JSON.parse(String(init.body)).enabled : true } })
    if (url.includes('settings/monitoring')) return answer({ status: monitoringStatus, body: init?.method === 'PUT' ? JSON.parse(String(init.body)) : MONITORING })
    if (url.includes('settings/audit')) return answer({ status: 200, body: { nodeRestrictionProbe: init?.method === 'PUT' ? JSON.parse(String(init.body)).nodeRestrictionProbe : false } })
    if (url.includes('settings/events')) return answer({ status: 200, body: { retentionDays: init?.method === 'PUT' ? JSON.parse(String(init.body)).retentionDays : 14 } })
    return answer(init?.method === 'PUT' ? put : get)
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const minutes = (name: string) => screen.getByRole('spinbutton', { name }) as HTMLInputElement

describe('Settings > Kubernetes', () => {
  it('shows the tuning in force with its defaults and bounds, and saves a change', async () => {
    const fetchMock = stub()
    renderWithProviders(<KubernetesSettingsTab />)
    await screen.findByText('VMs created or destroyed at once')
    expect(minutes('Deployment timeout').value).toBe('60')
    expect(minutes('Destruction timeout').value).toBe('30')
    expect(screen.getByText(/15 to 240 minutes, default 60/)).toBeTruthy()

    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'VMs created or destroyed at once' }))
    fireEvent.click(await screen.findByRole('option', { name: '3' }))
    fireEvent.change(minutes('Deployment timeout'), { target: { value: '90' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('Settings saved.')).toBeTruthy()
    const put = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT')!
    expect(JSON.parse(String(put[1]!.body))).toEqual({ parallelism: 3, applyTimeoutMinutes: 90, destroyTimeoutMinutes: 30 })
  })

  it('keeps Save off while a value is outside its bounds', async () => {
    stub()
    renderWithProviders(<KubernetesSettingsTab />)
    await screen.findByText('VMs created or destroyed at once')
    fireEvent.change(minutes('Destruction timeout'), { target: { value: '500' } })
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(minutes('Destruction timeout'), { target: { value: '45' } })
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('says why the settings cannot be read or saved', async () => {
    stub(undefined, { status: 502, body: { error: 'unavailable' } })
    renderWithProviders(<KubernetesSettingsTab />)
    expect(await screen.findByText('The orchestrator is unreachable.')).toBeTruthy()
    cleanup()

    stub({ status: 400, body: { error: 'invalid_settings' } })
    renderWithProviders(<KubernetesSettingsTab />)
    await screen.findByText('VMs created or destroyed at once')
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(screen.getByText('A value is outside its bounds.')).toBeTruthy())
  })

  it('turns the pods\' terminal and files off and on for the platform', async () => {
    const fetchMock = stub()
    renderWithProviders(<KubernetesSettingsTab />)
    const toggle = await screen.findByRole('checkbox', { name: 'Allow terminal and files' }) as HTMLInputElement
    await waitFor(() => expect(toggle.checked).toBe(true))
    fireEvent.click(toggle)
    await waitFor(() => expect(toggle.checked).toBe(false))
    const put = fetchMock.mock.calls.find(([u, i]) => String(u).includes('pod-access') && i?.method === 'PUT')!
    expect(JSON.parse(String(put[1]!.body))).toEqual({ enabled: false })
  })

  it('keeps the event history the number of days asked, 1 to 90', async () => {
    const fetchMock = stub()
    renderWithProviders(<KubernetesSettingsTab />)
    const days = await screen.findByRole('spinbutton', { name: 'Event history retention' }) as HTMLInputElement
    await waitFor(() => expect(days.value).toBe('14'))
    const save = screen.getByRole('button', { name: 'Save retention' }) as HTMLButtonElement
    expect(save.disabled).toBe(true)
    fireEvent.change(days, { target: { value: '91' } })
    expect(save.disabled).toBe(true)
    fireEvent.change(days, { target: { value: '30' } })
    fireEvent.click(save)
    await waitFor(() => expect(fetchMock.mock.calls.some(([u, i]) => String(u).includes('settings/events') && i?.method === 'PUT')).toBe(true))
    const put = fetchMock.mock.calls.find(([u, i]) => String(u).includes('settings/events') && i?.method === 'PUT')!
    expect(JSON.parse(String(put[1]!.body))).toEqual({ retentionDays: 30 })
    await waitFor(() => expect(save.disabled).toBe(true))
  })

  it('reads the sweep and alert settings, and saves a change', async () => {
    const fetchMock = stub()
    renderWithProviders(<KubernetesSettingsTab />)
    await screen.findByText('Cluster monitoring')
    const interval = screen.getByRole('spinbutton', { name: 'Sweep every' }) as HTMLInputElement
    expect(interval.value).toBe('2')
    fireEvent.change(interval, { target: { value: '5' } })
    fireEvent.click(screen.getByRole('switch', { name: 'Kubernetes alerts' }))
    fireEvent.click(screen.getByRole('button', { name: 'Save monitoring' }))
    await waitFor(() => expect(fetchMock.mock.calls.some(([u, i]) => String(u).includes('settings/monitoring') && (i as RequestInit)?.method === 'PUT')).toBe(true))
    const put = fetchMock.mock.calls.find(([u, i]) => String(u).includes('settings/monitoring') && (i as RequestInit)?.method === 'PUT')!
    expect(JSON.parse(String((put[1] as RequestInit).body))).toEqual({ ...MONITORING, intervalMinutes: 5, alertsEnabled: false })
  })

  it('keeps the monitoring Save off while a value is outside its bounds', async () => {
    stub()
    renderWithProviders(<KubernetesSettingsTab />)
    await screen.findByText('Cluster monitoring')
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Sweep every' }), { target: { value: '20' } })
    expect((screen.getByRole('button', { name: 'Save monitoring' }) as HTMLButtonElement).disabled).toBe(true)
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Sweep every' }), { target: { value: '3' } })
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Critical before expiry' }), { target: { value: '40' } })
    expect((screen.getByRole('button', { name: 'Save monitoring' }) as HTMLButtonElement).disabled).toBe(true)
  })

  it('hides the monitoring card from a tenant other than the provider', async () => {
    stub(undefined, undefined, 404)
    renderWithProviders(<KubernetesSettingsTab />)
    await screen.findByText('VMs created or destroyed at once')
    await new Promise(r => setTimeout(r, 50))
    expect(screen.queryByText('Cluster monitoring')).toBeNull()
  })

  it('offers the active NodeRestriction test off, warns about it, and saves it', async () => {
    const fetchMock = stub()
    renderWithProviders(<KubernetesSettingsTab />)
    const toggle = await screen.findByRole('switch', { name: /Active NodeRestriction test/ })
    expect((toggle as HTMLInputElement).checked).toBe(false)
    expect(screen.getByText(/Intrusion detection tools/)).toBeTruthy()
    fireEvent.click(toggle)
    await waitFor(() => expect(fetchMock.mock.calls.some(([u, i]) => String(u).includes('settings/audit') && (i as RequestInit)?.method === 'PUT')).toBe(true))
    const put = fetchMock.mock.calls.find(([u, i]) => String(u).includes('settings/audit') && (i as RequestInit)?.method === 'PUT')!
    expect(JSON.parse(String((put[1] as RequestInit).body))).toEqual({ nodeRestrictionProbe: true })
    await waitFor(() => expect((screen.getByRole('switch', { name: /Active NodeRestriction test/ }) as HTMLInputElement).checked).toBe(true))
  })
})
