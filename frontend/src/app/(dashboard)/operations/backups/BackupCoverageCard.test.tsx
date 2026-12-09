import React from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { fireEvent, renderWithProviders, screen, waitFor, within } from '@/__tests__/setup/renderWithProviders'
import { COVERAGE_ALERTS_KEY, COVERAGE_GRACE_KEY, COVERAGE_TAG_KEY } from '@/lib/backups/coverage'

import BackupCoverageCard from './BackupCoverageCard'

const showToast = vi.fn()
const { vdcTenant } = vi.hoisted(() => ({ vdcTenant: { value: false } }))
vi.mock('@/hooks/useIsVdcTenant', () => ({ useIsVdcTenant: () => vdcTenant.value }))
vi.mock('@/contexts/ToastContext', () => ({ useToast: () => ({ showToast }) }))

type Reply = { ok?: boolean; status?: number; body?: unknown }
type Route = (url: string, init?: RequestInit) => Reply | undefined

const guest = (vmid: string, extra: Record<string, unknown> = {}) => ({
  connId: 'c1', connectionName: 'PVE-A', node: 'pve1', nodeStatus: 'online', vmid, type: 'qemu', name: `vm-${vmid}`,
  status: 'running', tags: [], pool: null, reason: 'not_selected', jobIds: [], createdAt: 1_790_000_000, ...extra,
})

const coverage = (guests: unknown[], extra: Record<string, unknown> = {}) => ({
  data: {
    guests,
    summary: { total: 30, covered: 30 - guests.length, uncovered: guests.length, ignored: { template: 2, tag: 1, grace: 3 } },
    settings: { graceHours: 24, excludeTag: 'no-backup' },
    errors: [],
    ...extra,
  },
})

let calls: Array<{ url: string; init?: RequestInit }> = []

function mockFetch(route: Route) {
  calls = []
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    calls.push({ url, init })
    const reply = route(url, init) ?? { ok: true, body: {} }
    const ok = reply.ok ?? true
    return { ok, status: reply.status ?? (ok ? 200 : 500), json: async () => reply.body } as Response
  }) as typeof fetch
}

const expand = () => fireEvent.click(screen.getByText('Backup coverage'))

beforeEach(() => showToast.mockClear())
afterEach(() => cleanup())

describe('BackupCoverageCard', () => {
  it('summarises the coverage, filters by cluster, reason and search, and pages the list', async () => {
    const guests = [
      ...Array.from({ length: 22 }, (_, i) => guest(String(100 + i))),
      guest('900', { connId: 'c2', connectionName: 'PVE-B', name: 'db-main', reason: 'excluded', type: 'lxc', status: 'stopped', nodeStatus: undefined, jobIds: ['backup-1'], pool: 'prod', tags: ['db'], createdAt: null }),
    ]
    mockFetch(url => (url === '/api/v1/backups/coverage' ? { body: coverage(guests) } : undefined))
    renderWithProviders(<BackupCoverageCard />)

    expect(await screen.findByText('7 of 30 guests covered')).toBeInTheDocument()
    expect(screen.getByText('23 uncovered')).toBeInTheDocument()
    expand()
    expect(screen.getByText('Not listed: 2 templates · 1 guest tagged no-backup · 3 guests created less than 24 h ago')).toBeInTheDocument()
    expect(screen.getByText('1-20 of 23')).toBeInTheDocument()
    expect(screen.getAllByText(/^vm-1\d\d$/)).toHaveLength(20)

    fireEvent.click(screen.getByRole('button', { name: /next page/i }))
    expect(screen.getByText('21-23 of 23')).toBeInTheDocument()
    expect(screen.getByText('db-main')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('Search a guest'), { target: { value: 'db-main' } })
    expect(screen.getByText('db-main')).toBeInTheDocument()
    expect(screen.queryByText('vm-100')).toBeNull()

    fireEvent.change(screen.getByLabelText('Search a guest'), { target: { value: 'nothing-matches' } })
    expect(screen.getByText('No guest matches these filters')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Search a guest'), { target: { value: '' } })

    fireEvent.mouseDown(within(screen.getByText('Cluster', { selector: 'label' }).parentElement as HTMLElement).getByRole('combobox'))
    fireEvent.click(await screen.findByRole('option', { name: 'PVE-B' }))
    expect(screen.getByText('db-main')).toBeInTheDocument()
    expect(screen.queryByText('vm-100')).toBeNull()

    fireEvent.mouseDown(within(screen.getByText('Reason', { selector: 'label' }).parentElement as HTMLElement).getByRole('combobox'))
    fireEvent.click(await screen.findByRole('option', { name: 'Selected by no backup job' }))
    expect(screen.getByText('No guest matches these filters')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(calls.filter(c => c.url === '/api/v1/backups/coverage')).toHaveLength(2))
  })

  it('reports a cluster it could not read, an empty list and a failed load', async () => {
    mockFetch(() => ({ body: coverage([], { errors: [{ connId: 'c9', connectionName: 'PVE-Z' }] }) }))
    const { unmount } = renderWithProviders(<BackupCoverageCard />)
    expect(await screen.findByText('All covered')).toBeInTheDocument()
    expand()
    expect(screen.getByText('Every guest is covered by a backup job')).toBeInTheDocument()
    expect(screen.getByText('Coverage unknown for PVE-Z: their backup jobs could not be read.')).toBeInTheDocument()
    unmount()

    mockFetch(() => ({ ok: false, status: 502 }))
    renderWithProviders(<BackupCoverageCard />)
    expand()
    expect(await screen.findByText('Could not load the backup coverage')).toBeInTheDocument()
  })

  it('saves the coverage settings with the rest of the thresholds and runs a check', async () => {
    const onPut = vi.fn()
    mockFetch((url, init) => {
      if (url === '/api/v1/backups/coverage') return { body: coverage([guest('101')]) }
      if (url === '/api/v1/settings/alerts/thresholds' && init?.method === 'PUT') { onPut(JSON.parse(String(init.body))); return { body: {} } }
      if (url === '/api/v1/settings/alerts/thresholds') return { body: { cpu_warning: 80, [COVERAGE_GRACE_KEY]: 12, [COVERAGE_TAG_KEY]: 'skip', [COVERAGE_ALERTS_KEY]: 0 } }
      return { body: {} }
    })
    renderWithProviders(<BackupCoverageCard canEditSettings />)
    await screen.findByText('1 uncovered')
    fireEvent.click(screen.getByRole('button', { name: 'Coverage settings' }))

    const dialog = await screen.findByRole('dialog')
    const tag = await within(dialog).findByLabelText('Exclusion tag')
    expect(tag).toHaveValue('skip')
    fireEvent.change(tag, { target: { value: 'Bad Tag!' } })
    expect(within(dialog).getByText('Lowercase letters, digits and _ + . - only')).toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.change(tag, { target: { value: 'No-Backup' } })
    fireEvent.click(within(dialog).getByLabelText('Alert on uncovered guests'))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))

    await waitFor(() => expect(onPut).toHaveBeenCalledWith({ cpu_warning: 80, [COVERAGE_GRACE_KEY]: 12, [COVERAGE_TAG_KEY]: 'no-backup', [COVERAGE_ALERTS_KEY]: 1 }))
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Coverage settings saved', 'success'))
    expect(calls.some(c => c.url === '/api/v1/orchestrator/alerts/backup-coverage/check' && c.init?.method === 'POST')).toBe(true)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('closes the settings with an error when the thresholds cannot be read or saved', async () => {
    mockFetch((url, init) => {
      if (url === '/api/v1/backups/coverage') return { body: coverage([guest('101')]) }
      if (init?.method === 'PUT') return { ok: false, status: 500 }
      return { body: { [COVERAGE_GRACE_KEY]: 24 } }
    })
    renderWithProviders(<BackupCoverageCard canEditSettings />)
    await screen.findByText('1 uncovered')
    fireEvent.click(screen.getByRole('button', { name: 'Coverage settings' }))
    const dialog = await screen.findByRole('dialog')
    await within(dialog).findByLabelText('Exclusion tag')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Could not save the coverage settings', 'error'))

    cleanup()
    mockFetch(url => (url === '/api/v1/backups/coverage' ? { body: coverage([guest('101')]) } : { ok: false, status: 403 }))
    renderWithProviders(<BackupCoverageCard canEditSettings />)
    await screen.findByText('1 uncovered')
    fireEvent.click(screen.getByRole('button', { name: 'Coverage settings' }))
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Could not save the coverage settings', 'error'))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('adds a guest to the job that can take it and says why the others cannot', async () => {
    const onPost = vi.fn()
    const jobs = [
      { id: 'pool-job', enabled: true, selectionMode: 'pool', pool: 'prod', storage: 'pbs', schedule: '02:00' },
      { id: 'all-job', enabled: false, selectionMode: 'all', excludedVmids: ['101'], storage: 'pbs', schedule: '03:00', comment: 'Nightly' },
      { id: 'list-job', enabled: true, selectionMode: 'include', vmids: ['5'], storage: 'pbs', schedule: '04:00', node: 'pve1' },
    ]
    mockFetch((url, init) => {
      if (url === '/api/v1/backups/coverage') return { body: coverage([guest('101')]) }
      if (url === '/api/v1/connections/c1/backup-jobs') return { body: { data: { jobs } } }
      if (url.endsWith('/guests') && init?.method === 'POST') { onPost(url, JSON.parse(String(init.body))); return { body: { data: { disabled: false } } } }
      return { body: {} }
    })
    renderWithProviders(<BackupCoverageCard canAddToJob />)
    await screen.findByText('1 uncovered')
    expand()
    fireEvent.click(screen.getByRole('button', { name: 'Add to a backup job' }))

    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('Backs up pool prod: the guest joins it through the pool')).toBeInTheDocument()
    expect(within(dialog).getByText('Removes the guest from the exclusions of this job')).toBeInTheDocument()
    expect(within(dialog).getByText('This job is disabled: the guest stays uncovered until the job is enabled.')).toBeInTheDocument()
    expect(within(dialog).getByText('Adds the guest to the guests of this job')).toBeInTheDocument()
    expect(within(dialog).getByRole('radio', { name: /pbs · 04:00/ })).toBeChecked()

    fireEvent.click(within(dialog).getByRole('button', { name: 'Add' }))
    await waitFor(() => expect(onPost).toHaveBeenCalledWith('/api/v1/connections/c1/backup-jobs/list-job/guests', { vmid: '101' }))
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('vm-101 added to backup job list-job', 'success'))
  })

  it('warns when the job taking the guest is disabled, and reports a refused add', async () => {
    let refuse = false
    mockFetch((url, init) => {
      if (url === '/api/v1/backups/coverage') return { body: coverage([guest('101')]) }
      if (url === '/api/v1/connections/c1/backup-jobs') return { body: { data: { jobs: [{ id: 'off', enabled: false, selectionMode: 'include', vmids: ['5'] }] } } }
      if (init?.method === 'POST') return refuse ? { ok: false, status: 409, body: { error: 'busy' } } : { body: { data: { disabled: true } } }
      return { body: {} }
    })
    renderWithProviders(<BackupCoverageCard canAddToJob />)
    await screen.findByText('1 uncovered')
    expand()
    fireEvent.click(screen.getByRole('button', { name: 'Add to a backup job' }))
    let dialog = await screen.findByRole('dialog')
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Add' }))
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('vm-101 added to backup job off, which is disabled: enable it to cover the guest', 'warning'))

    refuse = true
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: 'Add to a backup job' }))
    dialog = await screen.findByRole('dialog')
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Add' }))
    await waitFor(() => expect(showToast).toHaveBeenCalledWith('Could not add the guest to the job: busy', 'error'))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  })

  it('offers the job creation on a cluster without job, and reports jobs it cannot read', async () => {
    const onCreateJob = vi.fn()
    let jobsReply: Reply = { body: { data: { jobs: [] } } }
    mockFetch(url => {
      if (url === '/api/v1/backups/coverage') return { body: coverage([guest('101')]) }
      if (url === '/api/v1/connections/c1/backup-jobs') return jobsReply
      return { body: {} }
    })
    renderWithProviders(<BackupCoverageCard canAddToJob onCreateJob={onCreateJob} />)
    await screen.findByText('1 uncovered')
    expand()
    fireEvent.click(screen.getByRole('button', { name: 'Add to a backup job' }))
    let dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('PVE-A has no backup job yet.')).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create a backup job' }))
    expect(onCreateJob).toHaveBeenCalledWith(expect.objectContaining({ connId: 'c1', vmid: '101' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())

    jobsReply = { ok: false, status: 500 }
    fireEvent.click(screen.getByRole('button', { name: 'Add to a backup job' }))
    dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('Could not load the backup jobs of this cluster')).toBeInTheDocument()
  })
})

describe('BackupCoverageCard for a vDC tenant: it neither chooses nor reads its hosts', () => {
  const jobs = [{ id: 'pinned-job', enabled: true, selectionMode: 'include', vmids: ['5'], storage: 'pbs', schedule: '04:00', node: 'pve2', comment: 'Nightly' }]
  const route: Route = url => {
    if (url === '/api/v1/backups/coverage') return { body: coverage([guest('101')]) }
    if (url === '/api/v1/connections/c1/backup-jobs') return { body: { data: { jobs } } }
    return { body: {} }
  }

  afterEach(() => { vdcTenant.value = false })

  it('lists the uncovered guests without their host, and a search on a host name finds nothing', async () => {
    vdcTenant.value = true
    mockFetch(route)
    renderWithProviders(<BackupCoverageCard canAddToJob />)
    await screen.findByText('1 uncovered')
    expand()

    expect(screen.getByText('vm-101')).toBeInTheDocument()
    expect(screen.queryByText('Node')).toBeNull()
    expect(screen.queryByText('pve1')).toBeNull()

    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'pve1' } })
    await waitFor(() => expect(screen.queryByText('vm-101')).toBeNull())
  })

  it('says a job runs on another host without naming it', async () => {
    vdcTenant.value = true
    mockFetch(route)
    renderWithProviders(<BackupCoverageCard canAddToJob />)
    await screen.findByText('1 uncovered')
    expand()
    fireEvent.click(screen.getByRole('button', { name: 'Add to a backup job' }))

    const dialog = await screen.findByRole('dialog')
    expect(await within(dialog).findByText('Only runs on one host, not the one this guest runs on')).toBeInTheDocument()
    expect(dialog).not.toHaveTextContent('pve2')
  })

  it('the provider reads the host of a guest and of a job', async () => {
    mockFetch(route)
    renderWithProviders(<BackupCoverageCard canAddToJob />)
    await screen.findByText('1 uncovered')
    expand()

    expect(screen.getByText('Node')).toBeInTheDocument()
    expect(screen.getByText('pve1')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Add to a backup job' }))
    expect(await within(await screen.findByRole('dialog')).findByText("Only runs on node pve2, not the guest's node")).toBeInTheDocument()
  })
})
