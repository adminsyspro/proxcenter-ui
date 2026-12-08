import { describe, it, expect, vi, afterEach } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import pruneFailed from '@/lib/backups/__fixtures__/vzdump/scheduled-pbs-prune-failed.json'
import { parseVzdumpLog } from '@/lib/backups/vzdumpLog'
import type { RunSummary } from '@/lib/backups/vzdumpRuns'

import BackupJobRunsDrawer from './BackupJobRunsDrawer'

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => 'en',
}))

const { vdcTenant } = vi.hoisted(() => ({ vdcTenant: { value: false } }))
vi.mock('@/hooks/useIsVdcTenant', () => ({ useIsVdcTenant: () => vdcTenant.value }))

const UPID = 'UPID:pve1:001C9B56:09EE7859:6AB525DA:vzdump:9882:root@pam:'
const OK_UPID = 'UPID:pve1:00000001:00000001:6AB00000:vzdump:9882:root@pam:'
const detail = {
  task: { node: 'pve1', upid: UPID, status: 'job errors', start: 1790256602, end: 1790256604, user: 'root@pam' },
  log: parseVzdumpLog(pruneFailed as any, { taskStart: 1790256602 }),
  totalLines: pruneFailed.length,
}

const swrMock = vi.fn((url: string | null): any => ({ data: url ? { data: detail } : undefined, error: undefined, isLoading: false }))
vi.mock('@/hooks/useSWRFetch', () => ({ useSWRFetch: (url: string | null) => swrMock(url) }))

const RUNS: RunSummary[] = [
  {
    id: UPID, start: 1790256602, end: 1790256604, durationSec: 2, origin: 'scheduled', status: 'post_step_failed',
    statusDetail: { failed: 1, total: 1, step: 'prune' },
    tasks: [{ node: 'pve1', upid: UPID, status: 'job errors', start: 1790256602, end: 1790256604, vmids: [9882], logUnavailable: false }],
  },
  {
    id: OK_UPID, start: 1790170202, end: 1790170230, durationSec: 28, origin: 'manual', status: 'ok',
    statusDetail: { failed: 0, total: 1 },
    tasks: [{ node: 'pve1', upid: OK_UPID, status: 'OK', start: 1790170202, end: 1790170230, vmids: [9882], logUnavailable: false }],
  },
]

afterEach(() => {
  cleanup()
  vdcTenant.value = false
  swrMock.mockClear()
})

// The detail URL carries the drawer's window and the task state (#1003 final review F2/F7).
const detailUrl = (upid: string, query = '?days=30&state=done') =>
  `/api/v1/connections/conn-1/backup-jobs/runs/pve1/${encodeURIComponent(upid)}${query}`

function drawer(props: Record<string, any> = {}) {
  return <BackupJobRunsDrawer open onClose={() => {}} connectionId="conn-1" title="e2e-1003-probe" subtitle="15:28 · pbs" runs={RUNS} days={30} {...props} />
}

function renderDrawer(props: Record<string, any> = {}) {
  return render(drawer(props))
}

describe('BackupJobRunsDrawer', () => {
  it('lists the runs with their derived status and selects the newest', () => {
    renderDrawer()
    expect(screen.getAllByText('backups.runs.status.post.prune').length).toBeGreaterThan(0)
    expect(screen.getByText('backups.runs.status.ok')).toBeInTheDocument()
    expect(swrMock).toHaveBeenCalledWith(detailUrl(UPID))
  })

  it('opens the failed guest section and shows the prune error line', () => {
    renderDrawer()
    expect(screen.getByText(/missing Datastore\.Modify\|Datastore\.Prune/)).toBeVisible()
  })

  it('selects the run of the focused UPID (after Run now)', () => {
    renderDrawer({ focusUpid: OK_UPID })
    expect(swrMock).toHaveBeenCalledWith(detailUrl(OK_UPID))
  })

  it('switches run on click', async () => {
    renderDrawer()
    await userEvent.click(screen.getByText('backups.runs.status.ok'))
    expect(swrMock).toHaveBeenLastCalledWith(detailUrl(OK_UPID))
  })

  it('shows the empty state', () => {
    renderDrawer({ runs: [] })
    expect(screen.getByText('backups.runs.noRuns')).toBeInTheDocument()
  })

  // #1003 final review
  it('keeps the clicked run selected when a poll brings a new runs array', async () => {
    const { rerender } = renderDrawer({ focusUpid: UPID })
    await userEvent.click(screen.getByText('backups.runs.status.ok'))
    swrMock.mockClear()
    rerender(drawer({ focusUpid: UPID, runs: RUNS.map(r => ({ ...r })) }))
    expect(swrMock).toHaveBeenLastCalledWith(detailUrl(OK_UPID))
    expect(swrMock).not.toHaveBeenCalledWith(detailUrl(UPID))
  })

  it('fetches the log once more when a running task ends', () => {
    const running = [{ ...RUNS[0], status: 'running', tasks: [{ ...RUNS[0].tasks[0], status: 'running', end: null }] }]
    const { rerender } = renderDrawer({ runs: running })
    expect(swrMock).toHaveBeenCalledWith(detailUrl(UPID, '?days=30&state=running'))
    rerender(drawer({ runs: RUNS }))
    expect(swrMock).toHaveBeenLastCalledWith(detailUrl(UPID))
  })

  it('passes its window to the detail route', () => {
    renderDrawer({ days: 7 })
    expect(swrMock).toHaveBeenCalledWith(detailUrl(UPID, '?days=7&state=done'))
  })

  it('says when a node task list was truncated', () => {
    renderDrawer({ truncatedNodes: ['pve1'] })
    expect(screen.getByText('backups.runs.truncated')).toBeInTheDocument()
  })

  it('reports a log that failed to load as such', () => {
    swrMock.mockImplementation(() => ({ data: undefined, error: new Error('API error: 500'), isLoading: false }))
    try {
      renderDrawer()
      expect(screen.getByText('backups.runs.logLoadError')).toBeInTheDocument()
    } finally {
      swrMock.mockImplementation((url: string | null) => ({ data: url ? { data: detail } : undefined, error: undefined, isLoading: false }))
    }
  })
})

describe('BackupJobRunsDrawer for a vDC tenant: it neither chooses nor reads its hosts', () => {
  const unavailable: RunSummary[] = [{ ...RUNS[0], tasks: [{ ...RUNS[0].tasks[0], logUnavailable: true }] }]

  it('shows no host column in the guests of a run', () => {
    vdcTenant.value = true
    renderDrawer()

    expect(screen.queryByText('backups.runs.node')).toBeNull()
    expect(screen.queryByText('pve1')).toBeNull()
    expect(screen.getByText('backups.runs.guest')).toBeTruthy()
  })

  it('says a log is unavailable without naming the host', () => {
    vdcTenant.value = true
    renderDrawer({ runs: unavailable })

    expect(screen.getByRole('alert').textContent).toBe('backups.runs.logUnavailable')
  })

  it('the provider reads the host of a run, and of a log that is unavailable', () => {
    renderDrawer()
    expect(screen.getByText('backups.runs.node')).toBeTruthy()
    expect(screen.getAllByText('pve1').length).toBeGreaterThan(0)
    cleanup()

    renderDrawer({ runs: unavailable })
    expect(screen.getByRole('alert').textContent).toBe('pve1: backups.runs.logUnavailable')
  })
})
