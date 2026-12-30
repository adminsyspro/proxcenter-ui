/**
 * The migration timeline of the task viewer (#1392): drawn from the task log
 * for migration tasks, absent for any other task or an unrecognised log.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'

import TaskDetailDialog from './TaskDetailDialog'

const { detail } = vi.hoisted(() => ({ detail: { current: null as any } }))

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))

const { vdcTenant } = vi.hoisted(() => ({ vdcTenant: { value: false } }))
vi.mock('@/hooks/useIsVdcTenant', () => ({ useIsVdcTenant: () => vdcTenant.value }))
vi.mock('@/hooks/useTaskDetail', () => ({ useTaskDetail: () => ({ data: detail.current }) }))

// jsdom has no layout, so no scrollIntoView. The viewer calls it 100 ms after new lines, possibly once the test is over.
const scrollIntoView = vi.fn()
Element.prototype.scrollIntoView = scrollIntoView

beforeEach(() => scrollIntoView.mockClear())

afterEach(() => {
  cleanup()
  vdcTenant.value = false
})

const UPID = 'UPID:pve3:0007AF11:06604734:6AFD3A3C:qmigrate:116:root@pam!root:'
const lines = (...t: string[]) => t.map((text, i) => ({ n: i + 1, t: text }))
const stage = (id: string) => screen.getByTestId(`migration-stage-${id}`).dataset.state

function show(task: Record<string, unknown>, details: Record<string, unknown>) {
  // The viewer clears its state when it opens, then takes what the poll
  // brings: the details arrive on a later render, as they do with SWR.
  const ui = () => <TaskDetailDialog open task={{ id: UPID, connectionId: 'c1', node: 'pve3', ...task }} onClose={() => {}} />
  detail.current = null
  const view = render(ui())
  detail.current = details
  view.rerender(ui())
}

describe('TaskDetailDialog - log', () => {
  it('follows the last line of a running task', async () => {
    show({ type: 'qmstart', status: 'running' }, { status: 'running', logs: lines('first', 'second') })

    await vi.waitFor(() => expect(scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth' }))
  })
})

describe('TaskDetailDialog - migration stages', () => {
  it('shows the running stage of a live migration', () => {
    show({ type: 'qmigrate', status: 'running' }, {
      status: 'running',
      logs: lines("starting migration of VM 116 to node 'pve2' (10.42.0.102)", 'start remote tunnel', 'migration active, transferred 139.7 MiB of 2.0 GiB VM-state, 160.3 MiB/s'),
    })

    expect(stage('prepare')).toBe('done')
    expect(stage('memory')).toBe('active')
    expect(stage('finalize')).toBe('pending')
    expect(screen.queryByTestId('migration-stage-disks')).not.toBeInTheDocument()
  })

  it('marks the stage a failed migration stopped at, reading the type from the UPID', () => {
    show({ status: 'migration aborted' }, {
      status: 'stopped',
      exitstatus: 'migration aborted',
      logs: lines("starting migration of VM 116 to node 'pve2' (10.42.0.102)", "found local disk 'ZFS-Pool:vm-116-disk-0' (attached)", 'ERROR: migration aborted'),
    })

    expect(stage('prepare')).toBe('error')
    expect(stage('disks')).toBe('pending')
  })

  // Lab 28/12: a cross-cluster migration stopped during the disk copy ends with "migration problems".
  const DISK_COPY = lines("starting migration of VM 116 to node 'pve2' (10.42.0.102)", 'starting storage migration', 'mirror-scsi4: transferred 448.0 MiB of 3.0 GiB (14.58%) in 11s', 'aborting phase 2 - cleanup resources')

  it('shows a migration that failed as failed, at the stage it stopped at', () => {
    show({ type: 'qmigrate', status: 'migration problems' }, { status: 'stopped', exitstatus: 'migration problems', failureReason: 'broken pipe', logs: DISK_COPY })

    expect(stage('disks')).toBe('error')
    expect(screen.getByText('jobs.failed')).toBeInTheDocument()
    expect(screen.queryByText('tasks.status.completedWithWarnings')).not.toBeInTheDocument()
  })

  it('keeps a migration whose cleanup alone went wrong as completed with warnings', () => {
    show({ type: 'qmigrate', status: 'migration problems' }, { status: 'stopped', exitstatus: 'migration problems', failureReason: null, logs: [...DISK_COPY.slice(0, 3), { n: 4, t: 'migration status: completed' }] })

    expect(stage('disks')).toBe('done')
    expect(stage('finalize')).toBe('done')
    expect(screen.getByText('tasks.status.completedWithWarnings')).toBeInTheDocument()
  })

  it('leaves a migration stopped by hand at the stage it had reached', () => {
    show({ type: 'qmigrate', status: 'received interrupt' }, { status: 'stopped', exitstatus: 'received interrupt', failureReason: null, logs: DISK_COPY })

    expect(stage('disks')).toBe('error')
    expect(stage('finalize')).toBe('pending')
  })

  it('draws nothing for another task type or an unrecognised log', () => {
    show({ id: 'UPID:pve3:1:2:3:qmstart:116:root@pam:', type: 'qmstart', status: 'OK' }, { status: 'stopped', exitstatus: 'OK', logs: lines("starting migration of VM 116 to node 'pve2'", 'TASK OK') })
    expect(screen.queryByTestId('migration-stages')).not.toBeInTheDocument()
    cleanup()

    show({ type: 'qmigrate', status: 'OK' }, { status: 'stopped', exitstatus: 'OK', logs: lines('trying to acquire lock...', 'TASK OK') })
    expect(screen.queryByTestId('migration-stages')).not.toBeInTheDocument()
  })

  it('offers the log export next to the copy', () => {
    show({ type: 'qmigrate', status: 'OK' }, { status: 'stopped', exitstatus: 'OK', logs: lines('TASK OK') })

    expect(screen.getByTestId('task-export-logs')).toBeEnabled()
  })

  it('exports the whole log as a text file named after the task', async () => {
    const createObjectURL = vi.fn((_blob: Blob) => 'blob:task-log')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', Object.assign(URL, { createObjectURL, revokeObjectURL }))
    const clicked: string[] = []
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { clicked.push(this.download) })
    show({ type: 'qmigrate', status: 'OK' }, { status: 'stopped', exitstatus: 'OK', logs: lines('2026-11-18 06:39:19 start remote tunnel', 'TASK OK') })

    fireEvent.click(screen.getByTestId('task-export-logs'))

    expect(clicked).toEqual(['task-qmigrate-116-6AFD3A3C.log'])
    expect(await createObjectURL.mock.calls[0][0].text()).toBe('2026-11-18 06:39:19 start remote tunnel\nTASK OK\n')
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:task-log')
    click.mockRestore()
    vi.unstubAllGlobals()
  })
})

describe('TaskDetailDialog for a vDC tenant: it neither chooses nor reads its hosts', () => {
  const task = { id: 'UPID:pve3:1:2:3:qmstart:116:root@pam:', type: 'qmstart', status: 'OK' }
  const details = { status: 'stopped', exitstatus: 'OK', logs: lines('TASK OK') }

  it('shows the task without the host it ran on', () => {
    vdcTenant.value = true
    show(task, details)

    expect(screen.queryByText('tasks.detail.node')).not.toBeInTheDocument()
    expect(screen.queryByText('pve3')).not.toBeInTheDocument()
    expect(screen.getByText('tasks.detail.user')).toBeInTheDocument()
  })

  it('the provider reads the host of the task', () => {
    show(task, details)

    expect(screen.getByText('tasks.detail.node')).toBeInTheDocument()
    expect(screen.getByText('pve3')).toBeInTheDocument()
  })
})

describe('TaskDetailDialog - what the operator does with a task', () => {
  const running = { id: 'UPID:pve3:1:2:3:vzdump:116:root@pam:', type: 'vzdump', status: 'running' }
  const details = {
    status: 'running', user: 'root@pam', progress: 42.4, message: 'Copying', speed: '120 MiB/s', eta: '2m',
    totalLogLines: 9000, logs: lines('2026-11-18 06:39:19 INFO: 42%', 'ERROR: broken'), fromHistory: true
  }

  afterEach(() => { vi.unstubAllGlobals() })

  it('shows the progress, the truncated log and where the copy comes from', () => {
    show({ ...running, initiatedBy: { email: 'jane@example.com' } }, details)

    expect(screen.getByText('42%')).toBeInTheDocument()
    expect(screen.getByText('120 MiB/s')).toBeInTheDocument()
    expect(screen.getByText('tasks.detail.logsTruncated')).toBeInTheDocument()
    expect(screen.getByText('tasks.detail.fromHistory')).toBeInTheDocument()
    expect(screen.getByText('jane@example.com')).toBeInTheDocument()
    expect(screen.getByText('2026-11-18 06:39:19')).toBeInTheDocument()
  })

  it('stops a running task, or says why it could not', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({ ok: false, json: async () => ({ error: 'refused' }) }))
    vi.stubGlobal('fetch', fetchMock)
    show(running, details)
    // The tooltip names the span around the button.
    fireEvent.click(within(screen.getByLabelText('tasks.detail.stop')).getByRole('button'))

    expect(await screen.findByText('refused')).toBeInTheDocument()
    expect(fetchMock).toHaveBeenCalledWith(`/api/v1/tasks/c1/pve3/${encodeURIComponent(running.id)}`, { method: 'DELETE' })
  })

  it('copies the numbered log', async () => {
    const writeText = vi.fn(async () => {})
    Object.assign(navigator, { clipboard: { writeText } })
    show(running, details)
    fireEvent.click(screen.getByRole('button', { name: 'tasks.detail.copyLogs' }))

    expect(await screen.findByText('common.copied')).toBeInTheDocument()
    expect(writeText).toHaveBeenCalledWith('   1 2026-11-18 06:39:19 INFO: 42%\n   2 ERROR: broken')
  })

  it.each([
    ['OK', 'tasks.status.completed'],
    ['migration problems', 'tasks.status.completedWithWarnings'],
    ['received interrupt', 'tasks.status.stopped'],
    ['WARNINGS: 2', 'WARNINGS: 2'],
    ['command failed', 'command failed']
  ])('labels the exit status %s', (exitstatus, label) => {
    show({ ...running, status: 'stopped' }, { status: 'stopped', exitstatus, logs: [] })

    expect(screen.getByText(label)).toBeInTheDocument()
    expect(screen.getByText('tasks.detail.noLogsAvailable')).toBeInTheDocument()
  })
})
