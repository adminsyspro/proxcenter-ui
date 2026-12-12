import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { fireEvent, renderWithProviders, screen, waitFor } from '@/__tests__/setup/renderWithProviders'

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }))
vi.mock('@/contexts/ToastContext', () => ({ useToast: () => toast }))

import KubernetesSettingsTab from './KubernetesSettingsTab'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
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
const saveButton = () => screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement
const puts = (fetchMock: ReturnType<typeof stub>, part: string) =>
  fetchMock.mock.calls.filter(([u, i]) => String(u).includes(part) && (i as RequestInit | undefined)?.method === 'PUT')
const putBody = (fetchMock: ReturnType<typeof stub>, part: string) => JSON.parse(String((puts(fetchMock, part)[0][1] as RequestInit).body))

describe('Settings > Kubernetes', () => {
  it('shows the tuning in force with its defaults and bounds, and saves a change with the one Save at the bottom', async () => {
    const fetchMock = stub()
    renderWithProviders(<KubernetesSettingsTab />)
    await screen.findByText('VMs created or destroyed at once')
    expect(minutes('Deployment timeout').value).toBe('60')
    expect(minutes('Destruction timeout').value).toBe('30')
    expect(screen.getByText(/15 to 240 minutes, default 60/)).toBeTruthy()
    expect(screen.getAllByRole('button', { name: /save/i })).toHaveLength(1)
    expect(saveButton().disabled).toBe(true)

    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'VMs created or destroyed at once' }))
    fireEvent.click(await screen.findByRole('option', { name: '3' }))
    fireEvent.change(minutes('Deployment timeout'), { target: { value: '90' } })
    fireEvent.click(saveButton())

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Settings saved.'))
    expect(putBody(fetchMock, 'k8s/settings')).toEqual({ parallelism: 3, applyTimeoutMinutes: 90, destroyTimeoutMinutes: 30 })
    await waitFor(() => expect(saveButton().disabled).toBe(true))
  })

  it('keeps Save off while a value is outside its bounds', async () => {
    stub()
    renderWithProviders(<KubernetesSettingsTab />)
    await screen.findByText('VMs created or destroyed at once')
    fireEvent.change(minutes('Destruction timeout'), { target: { value: '500' } })
    await waitFor(() => expect(saveButton().disabled).toBe(true))
    fireEvent.change(minutes('Destruction timeout'), { target: { value: '45' } })
    await waitFor(() => expect(saveButton().disabled).toBe(false))
  })

  it('says why the settings cannot be read or saved', async () => {
    stub(undefined, { status: 502, body: { error: 'unavailable' } })
    renderWithProviders(<KubernetesSettingsTab />)
    expect(await screen.findByText('The orchestrator is unreachable.')).toBeTruthy()
    cleanup()

    stub({ status: 400, body: { error: 'invalid_settings' } })
    renderWithProviders(<KubernetesSettingsTab />)
    await screen.findByText('VMs created or destroyed at once')
    fireEvent.change(minutes('Deployment timeout'), { target: { value: '90' } })
    await waitFor(() => expect(saveButton().disabled).toBe(false))
    fireEvent.click(saveButton())
    await waitFor(() => expect(screen.getByText('A value is outside its bounds.')).toBeTruthy())
    expect(toast.error).toHaveBeenCalledWith('Not everything could be saved: the section concerned says why.')
  })

  it('turns the pods\' terminal and files off for the platform on Save, not on the flip', async () => {
    const fetchMock = stub()
    renderWithProviders(<KubernetesSettingsTab />)
    const toggle = await screen.findByRole('checkbox', { name: 'Allow terminal and files' }) as HTMLInputElement
    await waitFor(() => expect(toggle.checked).toBe(true))
    fireEvent.click(toggle)
    expect(toggle.checked).toBe(false)
    expect(puts(fetchMock, 'pod-access')).toHaveLength(0)
    await waitFor(() => expect(saveButton().disabled).toBe(false))
    fireEvent.click(saveButton())
    await waitFor(() => expect(puts(fetchMock, 'pod-access')).toHaveLength(1))
    expect(putBody(fetchMock, 'pod-access')).toEqual({ enabled: false })
  })

  it('keeps the event history the number of days asked, 1 to 90', async () => {
    const fetchMock = stub()
    renderWithProviders(<KubernetesSettingsTab />)
    const days = await screen.findByRole('spinbutton', { name: 'Event history retention' }) as HTMLInputElement
    await waitFor(() => expect(days.value).toBe('14'))
    expect(saveButton().disabled).toBe(true)
    fireEvent.change(days, { target: { value: '91' } })
    await waitFor(() => expect(saveButton().disabled).toBe(true))
    fireEvent.change(days, { target: { value: '30' } })
    await waitFor(() => expect(saveButton().disabled).toBe(false))
    fireEvent.click(saveButton())
    await waitFor(() => expect(puts(fetchMock, 'settings/events')).toHaveLength(1))
    expect(putBody(fetchMock, 'settings/events')).toEqual({ retentionDays: 30 })
    await waitFor(() => expect(saveButton().disabled).toBe(true))
  })

  it('reads the sweep and alert settings, and saves a change', async () => {
    const fetchMock = stub()
    renderWithProviders(<KubernetesSettingsTab />)
    await screen.findByText('Cluster monitoring')
    const interval = await screen.findByRole('spinbutton', { name: 'Sweep every' }) as HTMLInputElement
    expect(interval.value).toBe('2')
    fireEvent.change(interval, { target: { value: '5' } })
    fireEvent.click(screen.getByRole('switch', { name: 'Kubernetes alerts' }))
    await waitFor(() => expect(saveButton().disabled).toBe(false))
    fireEvent.click(saveButton())
    await waitFor(() => expect(puts(fetchMock, 'settings/monitoring')).toHaveLength(1))
    expect(putBody(fetchMock, 'settings/monitoring')).toEqual({ ...MONITORING, intervalMinutes: 5, alertsEnabled: false })
  })

  it('keeps Save off while a monitoring value is outside its bounds', async () => {
    stub()
    renderWithProviders(<KubernetesSettingsTab />)
    await screen.findByRole('spinbutton', { name: 'Sweep every' })
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Sweep every' }), { target: { value: '20' } })
    await waitFor(() => expect(saveButton().disabled).toBe(true))
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Sweep every' }), { target: { value: '3' } })
    await waitFor(() => expect(saveButton().disabled).toBe(false))
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Critical before expiry' }), { target: { value: '40' } })
    await waitFor(() => expect(saveButton().disabled).toBe(true))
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
    await waitFor(() => expect((toggle as HTMLInputElement).checked).toBe(false))
    expect(screen.getByText(/Intrusion detection tools/)).toBeTruthy()
    fireEvent.click(toggle)
    await waitFor(() => expect(saveButton().disabled).toBe(false))
    fireEvent.click(saveButton())
    await waitFor(() => expect(puts(fetchMock, 'settings/audit')).toHaveLength(1))
    expect(putBody(fetchMock, 'settings/audit')).toEqual({ nodeRestrictionProbe: true })
    await waitFor(() => expect(saveButton().disabled).toBe(true))
  })

  it('writes every changed section with one click, and only those', async () => {
    const fetchMock = stub()
    renderWithProviders(<KubernetesSettingsTab />)
    const days = await screen.findByRole('spinbutton', { name: 'Event history retention' }) as HTMLInputElement
    await waitFor(() => expect(days.value).toBe('14'))
    fireEvent.change(days, { target: { value: '30' } })
    fireEvent.click(await screen.findByRole('switch', { name: /Active NodeRestriction test/ }))
    await waitFor(() => expect(saveButton().disabled).toBe(false))
    fireEvent.click(saveButton())
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Settings saved.'))
    expect(puts(fetchMock, 'settings/events')).toHaveLength(1)
    expect(puts(fetchMock, 'settings/audit')).toHaveLength(1)
    expect(puts(fetchMock, 'settings/monitoring')).toHaveLength(0)
    expect(puts(fetchMock, 'pod-access')).toHaveLength(0)
    expect(fetchMock.mock.calls.filter(([u, i]) => String(u).endsWith('/api/v1/k8s/settings') && (i as RequestInit | undefined)?.method === 'PUT')).toHaveLength(0)
  })

  it('puts every changed section back to its saved values on Discard changes, without writing anything', async () => {
    const fetchMock = stub()
    renderWithProviders(<KubernetesSettingsTab />)
    const days = await screen.findByRole('spinbutton', { name: 'Event history retention' }) as HTMLInputElement
    await waitFor(() => expect(days.value).toBe('14'))
    const discard = screen.getByRole('button', { name: 'Discard changes' }) as HTMLButtonElement
    expect(discard.disabled).toBe(true)
    fireEvent.change(days, { target: { value: '30' } })
    fireEvent.change(minutes('Deployment timeout'), { target: { value: '90' } })
    const probe = await screen.findByRole('switch', { name: /Active NodeRestriction test/ }) as HTMLInputElement
    fireEvent.click(probe)
    await waitFor(() => expect(discard.disabled).toBe(false))
    fireEvent.click(discard)
    await waitFor(() => expect(days.value).toBe('14'))
    expect(minutes('Deployment timeout').value).toBe('60')
    expect(probe.checked).toBe(false)
    await waitFor(() => expect(saveButton().disabled).toBe(true))
    expect(discard.disabled).toBe(true)
    expect(fetchMock.mock.calls.some(([, i]) => (i as RequestInit | undefined)?.method === 'PUT')).toBe(false)
  })
})
