/**
 * Every threshold card of the alerts tab, driven the way an operator does:
 * each slider moved and each switch flipped ends in the saved payload. Plus
 * the load and save failures, and the immediate checks a save starts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { renderWithProviders, screen, waitFor, within, fireEvent } from '@/__tests__/setup/renderWithProviders'

import AlertThresholdsTab from './AlertThresholdsTab'

vi.mock('@/contexts/LicenseContext', () => ({
  useLicense: () => ({ isEnterprise: true, isLicensed: true, loading: false }),
}))

const ENDPOINT = '/api/v1/settings/alerts/thresholds'
const BACKUP_CHECK = '/api/v1/orchestrator/alerts/backup-coverage/check'
const SFLOW_CHECK = '/api/v1/orchestrator/sflow/health/check'

interface FakeResponse {
  ok: boolean
  status: number
  json: () => Promise<unknown>
}

type Route = (init?: RequestInit) => FakeResponse | Promise<FakeResponse>

const answer = (body: unknown, status = 200): FakeResponse => ({ ok: status < 400, status, json: async () => body })

let puts: Array<Record<string, unknown>> = []

function stubFetch(stored: Record<string, unknown> = {}, routes: Record<string, Route> = {}) {
  puts = []
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const route = routes[`${method} ${url}`]
    if (method === 'PUT' && url === ENDPOINT) puts.push(JSON.parse(String(init?.body)) as Record<string, unknown>)
    if (route) return route(init)
    if (method === 'PUT') return answer(JSON.parse(String(init?.body)))
    if (method === 'POST') return answer({})

    return answer(stored)
  })
  vi.stubGlobal('fetch', fetchMock)

  return fetchMock
}

const lastPut = () => puts.at(-1) ?? {}

async function openSection(name: string) {
  fireEvent.click(await screen.findByRole('tab', { name }))
}

async function card(title: string) {
  const heading = await screen.findByText(title, { selector: 'h6' })

  return within(heading.closest('.MuiCard-root') as HTMLElement)
}

const setSlider = (slider: HTMLElement, value: number) => fireEvent.change(slider, { target: { value: String(value) } })

const toggle = (c: Awaited<ReturnType<typeof card>>) => fireEvent.click(c.getAllByRole('switch')[0])

async function save() {
  fireEvent.click(screen.getByRole('button', { name: 'Save' }))
  await waitFor(() => expect(puts.length).toBeGreaterThan(0))
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('AlertThresholdsTab resource usage', () => {
  it('saves the CPU, memory and storage pairs moved on their sliders', async () => {
    stubFetch()
    renderWithProviders(<AlertThresholdsTab />)

    for (const [title, warning, critical] of [['CPU', 70, 95], ['Memory', 65, 85], ['Storage', 75, 98]] as const) {
      const sliders = (await card(title)).getAllByRole('slider')
      setSlider(sliders[0], warning)
      setSlider(sliders[1], critical)
    }
    await save()

    expect(lastPut()).toMatchObject({
      cpu_warning: 70, cpu_critical: 95, memory_warning: 65, memory_critical: 85, storage_warning: 75, storage_critical: 98,
    })
    expect(await screen.findByText('Thresholds saved')).not.toBeNull()
  })
})

describe('AlertThresholdsTab performance and replication', () => {
  it('turns every check on, moves each slider, and saves them', async () => {
    stubFetch({ osd_latency_critical: 0, ceph_noout_max_hours: 0, ceph_noout_orphan_minutes: 0, ceph_stretch_alerts: 0, disk_latency_critical: 0, disk_latency_peak_critical: 0, replication_rpo_grace_percent: 0, replication_failure_alerts: 0 })
    renderWithProviders(<AlertThresholdsTab />)
    await openSection('Performance & replication')

    const osd = await card('Ceph OSD latency')
    expect(osd.getByText('Disabled')).not.toBeNull()
    toggle(osd)
    const osdSliders = osd.getAllByRole('slider')
    // The critical thumb first: the warning one cannot pass it.
    setSlider(osdSliders[1], 400)
    setSlider(osdSliders[0], 150)

    const noout = await card('Ceph noout left set')
    toggle(noout)
    setSlider(noout.getByRole('slider'), 12)

    const orphan = await card('Ceph noout without maintenance')
    toggle(orphan)
    setSlider(orphan.getByRole('slider'), 60)

    const stretch = await card('Ceph stretch cluster')
    expect(stretch.getByText('Disabled')).not.toBeNull()
    toggle(stretch)
    expect(stretch.getByText('Only for clusters in Ceph stretch mode')).not.toBeNull()

    const disk = await card('Guest disk latency')
    toggle(disk)
    const diskSliders = disk.getAllByRole('slider')
    setSlider(diskSliders[0], 40)
    setSlider(diskSliders[1], 200)

    const peak = await card('Guest disk latency peak')
    toggle(peak)
    const peakSliders = peak.getAllByRole('slider')
    setSlider(peakSliders[0], 150)
    setSlider(peakSliders[1], 700)

    const rpo = await card('Replication RPO')
    toggle(rpo)
    setSlider(rpo.getByRole('slider'), 50)

    const failures = await card('Replication failures')
    expect(failures.getByText('Disabled')).not.toBeNull()
    toggle(failures)
    expect(failures.getByText('Warning, then critical once the retries are spent')).not.toBeNull()

    await save()

    expect(lastPut()).toMatchObject({
      osd_latency_warning: 150, osd_latency_critical: 400,
      ceph_noout_max_hours: 12, ceph_noout_orphan_minutes: 60, ceph_stretch_alerts: 1,
      disk_latency_warning: 40, disk_latency_critical: 200,
      disk_latency_peak_warning: 150, disk_latency_peak_critical: 700,
      replication_rpo_grace_percent: 50, replication_failure_alerts: 1,
    })
  })

  it('turns every enabled check off and saves zeros', async () => {
    stubFetch({ osd_latency_warning: 100, disk_latency_peak_warning: 100 })
    renderWithProviders(<AlertThresholdsTab />)
    await openSection('Performance & replication')

    for (const title of ['Ceph OSD latency', 'Ceph noout left set', 'Ceph noout without maintenance', 'Ceph stretch cluster', 'Guest disk latency peak', 'Replication RPO', 'Replication failures']) {
      toggle(await card(title))
    }
    await save()

    expect(lastPut()).toMatchObject({
      osd_latency_warning: 0, ceph_noout_max_hours: 0, ceph_noout_orphan_minutes: 0, ceph_stretch_alerts: 0,
      disk_latency_peak_warning: 0, replication_rpo_grace_percent: 0, replication_failure_alerts: 0,
    })
  })

  it('keeps the collection switch off when stored off', async () => {
    stubFetch({ disk_latency_collection: 0 })
    renderWithProviders(<AlertThresholdsTab />)
    await openSection('Performance & replication')

    const disk = await card('Guest disk latency')
    const collection = disk.getByRole('switch', { name: /Collect the latency/ }) as HTMLInputElement
    expect(collection.checked).toBe(false)
    fireEvent.click(collection)
    await save()

    expect(lastPut()).toMatchObject({ disk_latency_collection: 1 })
  })
})

describe('AlertThresholdsTab snapshots', () => {
  it('saves the stale snapshot age, its exclude pattern and the backup coverage switch', async () => {
    stubFetch({ backup_coverage_exclude_tag: '', backup_coverage_grace_hours: 48 })
    renderWithProviders(<AlertThresholdsTab />)
    await openSection('Snapshots')

    const stale = await card('Stale Snapshots')
    setSlider(stale.getByRole('slider'), 30)
    fireEvent.change(stale.getByLabelText('Exclude pattern (regex)'), { target: { value: '(?i)replica' } })

    const coverage = await card('Backup coverage')
    expect(coverage.getByText('Disabled')).not.toBeNull()
    toggle(coverage)
    expect(coverage.getByText(/less than 48 h ago and guests tagged - are left out/)).not.toBeNull()

    await save()

    expect(lastPut()).toMatchObject({ snapshot_max_age_days: 30, snapshot_exclude_pattern: '(?i)replica', backup_coverage_alerts: 1 })
  })

  it('switches the stale snapshot check off, then back on at seven days', async () => {
    stubFetch({ snapshot_exclude_pattern: null, backup_coverage_alerts: 1, backup_coverage_grace_hours: null })
    renderWithProviders(<AlertThresholdsTab />)
    await openSection('Snapshots')
    expect((await card('Backup coverage')).getByText(/less than 24 h ago and guests tagged no-backup/)).not.toBeNull()

    const stale = await card('Stale Snapshots')
    toggle(stale)
    expect(stale.getByText('Disabled')).not.toBeNull()
    toggle(await card('Backup coverage'))
    await save()
    expect(lastPut()).toMatchObject({ snapshot_max_age_days: 0, backup_coverage_alerts: 0 })

    toggle(stale)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(puts).toHaveLength(2))
    expect(lastPut()).toMatchObject({ snapshot_max_age_days: 7 })
  })
})

describe('AlertThresholdsTab recovery and telemetry', () => {
  it('saves the recovery margin and confirmations, clamped to their bounds', async () => {
    stubFetch()
    renderWithProviders(<AlertThresholdsTab />)
    await openSection('Collection & recovery')

    const recovery = await card('Alert recovery')
    const [margin, confirmations] = recovery.getAllByRole('spinbutton')
    fireEvent.change(margin, { target: { value: '80' } })
    fireEvent.change(confirmations, { target: { value: '20' } })
    await save()

    expect(lastPut()).toMatchObject({ recovery_margin: 50, recovery_confirmations: 10 })
  })

  it('turns the sFlow telemetry alerts back on from a stored off', async () => {
    stubFetch({ sflow_telemetry_alerts: 0, sflow_telemetry_grace_seconds: 0, sflow_telemetry_timeout_seconds: null })
    renderWithProviders(<AlertThresholdsTab />)
    await openSection('Network Flows')

    const telemetry = await card('sFlow telemetry')
    expect(telemetry.getByText('Disabled')).not.toBeNull()
    toggle(telemetry)
    expect((telemetry.getByRole('spinbutton', { name: /seconds of grace/ }) as HTMLInputElement).value).toBe('300')
    await save()

    expect(lastPut()).toMatchObject({ sflow_telemetry_alerts: 1 })
  })
})

describe('AlertThresholdsTab load and save failures', () => {
  it('reports a configuration that cannot be read, and keeps the defaults', async () => {
    stubFetch({}, { [`GET ${ENDPOINT}`]: () => answer({}, 503) })
    renderWithProviders(<AlertThresholdsTab />)

    expect(await screen.findByText('HTTP 503')).not.toBeNull()
    const sliders = (await card('CPU')).getAllByRole('slider')
    expect(sliders.map(s => s.getAttribute('aria-valuenow'))).toEqual(['80', '90'])
  })

  it('falls back to a generic load error for a non-Error failure', async () => {
    stubFetch({}, {
      [`GET ${ENDPOINT}`]: () => {
        const notAnError: unknown = 'down'
        throw notAnError
      },
    })
    renderWithProviders(<AlertThresholdsTab />)

    expect(await screen.findByText('Failed to load')).not.toBeNull()
  })

  it('shows the error the route answers on a refused save, then closes it', async () => {
    stubFetch({}, { [`PUT ${ENDPOINT}`]: () => answer({ error: 'cpu_critical below cpu_warning' }, 400) })
    renderWithProviders(<AlertThresholdsTab />)
    await card('CPU')

    await save()
    const message = await screen.findByText('cpu_critical below cpu_warning')
    fireEvent.click(within(message.closest('[role="alert"]') as HTMLElement).getByRole('button', { name: /close/i }))

    await waitFor(() => expect(screen.queryByText('cpu_critical below cpu_warning')).toBeNull())
  })

  it('names the HTTP status of a refused save without a JSON body', async () => {
    stubFetch({}, { [`PUT ${ENDPOINT}`]: () => ({ ok: false, status: 502, json: async () => { throw new Error('not json') } }) })
    renderWithProviders(<AlertThresholdsTab />)
    await card('CPU')

    await save()

    expect(await screen.findByText('HTTP 502')).not.toBeNull()
  })

  it('falls back to the generic save error for a non-Error failure', async () => {
    stubFetch({}, {
      [`PUT ${ENDPOINT}`]: () => {
        const notAnError: unknown = 'down'
        throw notAnError
      },
    })
    renderWithProviders(<AlertThresholdsTab />)
    await card('CPU')

    await save()

    expect(await screen.findByText('Failed to save thresholds')).not.toBeNull()
  })

  it('only logs the immediate checks it could not start', async () => {
    const fetchMock = stubFetch({}, {
      [`POST ${BACKUP_CHECK}`]: () => answer({}, 503),
      [`POST ${SFLOW_CHECK}`]: () => answer({}, 503),
    })
    renderWithProviders(<AlertThresholdsTab />)
    await card('CPU')

    await save()

    await waitFor(() => expect(console.warn).toHaveBeenCalledTimes(2))
    expect(fetchMock).toHaveBeenCalledWith(BACKUP_CHECK, { method: 'POST' })
    expect(await screen.findByText('Thresholds saved')).not.toBeNull()
  })

  it('only logs the immediate checks that fail outright', async () => {
    stubFetch({}, {
      [`POST ${BACKUP_CHECK}`]: () => { throw new Error('down') },
      [`POST ${SFLOW_CHECK}`]: () => { throw new Error('down') },
    })
    renderWithProviders(<AlertThresholdsTab />)
    await card('CPU')

    await save()

    await waitFor(() => expect(console.warn).toHaveBeenCalledTimes(2))
    expect(await screen.findByText('Thresholds saved')).not.toBeNull()
  })

  it('ignores a load that answers after the tab is gone', async () => {
    let release!: () => void
    stubFetch({}, {
      [`GET ${ENDPOINT}`]: () => new Promise<FakeResponse>(resolve => { release = () => resolve(answer({ cpu_warning: 60 })) }),
    })
    const view = renderWithProviders(<AlertThresholdsTab />)

    view.unmount()
    release()
    await Promise.resolve()

    expect(screen.queryByText('Alert thresholds')).toBeNull()
  })
})
