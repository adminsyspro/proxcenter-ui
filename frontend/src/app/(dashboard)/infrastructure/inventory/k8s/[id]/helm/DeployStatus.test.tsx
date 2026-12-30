import { afterEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen, within } from '@/__tests__/setup/renderWithProviders'
import { DeployStatus, PODS_SHOWN, PROGRESS_POLL_MS, elapsedParts, eventLook } from './DeployStatus'
import type { HelmOperation } from './useHelmOperation'
import type { ProgressEvent, ProgressPod } from '@/lib/k8s/helm/releaseProgress'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

const PROGRESS = '/api/v1/k8s/clusters/c1/helm/releases/default/uptime-kuma/progress'
const T0 = Date.parse('2026-12-06T14:02:11Z')

const RELEASE = '/api/v1/k8s/clusters/c1/helm/releases/default/uptime-kuma'
const UNINSTALL = `POST ${RELEASE}/uninstall`
const OPERATION = 'GET /api/v1/k8s/clusters/c1/helm/operations/op-u'
const HISTORY = `GET ${RELEASE}`
/** The install's own failed release: one revision, failed, never deployed. */
const OWN: Answer = { body: { revisions: [{ revision: 1, status: 'failed' }] } }
const DEPLOYED: Answer = { body: { revisions: [{ revision: 1, status: 'deployed' }] } }
const TWO: Answer = { body: { revisions: [{ revision: 2, status: 'failed' }, { revision: 1, status: 'deployed' }] } }

type Answer = { status?: number; body: unknown } | Error
/** The progress route answers `answers` in turn; the other calls (`METHOD url`) answer theirs, each in turn. */
function stub(answers: Answer[], others: Record<string, Answer[]> = {}) {
  const seen: Record<string, number> = {}
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url}`
    const list = key === `GET ${PROGRESS}` ? answers : (others[key] ?? [{ status: 404, body: { error: 'not_found' } }])
    seen[key] = (seen[key] ?? -1) + 1
    const a = list[Math.min(seen[key], list.length - 1)]
    if (a instanceof Error) throw a
    return { ok: (a.status ?? 200) < 400, status: a.status ?? 200, json: async () => a.body }
  })
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

const progress = (over: Record<string, unknown> = {}) => ({
  pods: [{ name: 'uptime-kuma-6f9c-x2', phase: 'Pending', ready: 0, total: 1, reason: 'ContainerCreating' }],
  volumes: [{ name: 'uptime-kuma', size: '4Gi', storageClass: 'CephStoragePool', phase: 'Bound' }],
  events: [
    { time: '2026-12-06T14:02:15Z', type: 'Normal', reason: 'Pulling', message: 'Pulling image "louislam/uptime-kuma:2.5.0"' },
    { time: '2026-12-06T14:02:14Z', type: 'Warning', reason: 'FailedMount', message: 'MountVolume.SetUp failed' },
  ],
  ...over,
})

type Props = React.ComponentProps<typeof DeployStatus>
function mount(op: HelmOperation, props: Partial<Props> = {}) {
  const handlers = { onClose: vi.fn(), onOpen: vi.fn(), onBack: vi.fn() }
  const view = (o: HelmOperation) => (
    <DeployStatus
      clusterId="c1" op={o} chart="uptime-kuma" version="4.2.0" publisher="Uptime-Kuma" verified
      target={{ namespace: 'default', release: 'uptime-kuma' }} isUpgrade={false} {...handlers} {...props}
    />
  )
  const r = renderWithProviders(view(op))
  return { ...handlers, rerender: (o: HelmOperation) => r.rerender(view(o)) }
}
const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms) }) }
/** The visible step of this label (the live region repeats the label, outside the list). */
const stepOf = (label: string) => screen.getAllByText(label).map(e => e.closest('li')).find(Boolean) as HTMLElement
const NAME_TAKEN = 'A release of this name already exists in this namespace: choose another name.'

describe('elapsedParts', () => {
  it('seconds, minutes and seconds, hours and minutes; never negative', () => {
    expect(elapsedParts(12_400)).toEqual({ key: 'seconds', values: { s: 12 } })
    expect(elapsedParts(72_000)).toEqual({ key: 'minutes', values: { m: 1, s: 12 } })
    expect(elapsedParts(3_780_000)).toEqual({ key: 'hours', values: { h: 1, m: 3 } })
    expect(elapsedParts(-5_000)).toEqual({ key: 'seconds', values: { s: 0 } })
  })
})

describe('eventLook', () => {
  it.each([
    ['Scheduled', 'Normal', 'ri-calendar-check-line', 'neutral'],
    ['Pulling', 'Normal', 'ri-download-2-line', 'neutral'],
    ['Pulled', 'Normal', 'ri-download-2-line', 'neutral'],
    ['Started', 'Normal', 'ri-play-circle-line', 'neutral'],
    ['Killing', 'Normal', 'ri-stop-circle-line', 'neutral'],
    ['SuccessfulAttachVolume', 'Normal', 'ri-links-line', 'neutral'],
    ['ProvisioningSucceeded', 'Normal', 'ri-hard-drive-3-line', 'neutral'],
    ['WaitForFirstConsumer', 'Normal', 'ri-hourglass-line', 'neutral'],
    ['ScalingReplicaSet', 'Normal', 'ri-stack-line', 'neutral'],
    ['SuccessfulCreate', 'Normal', 'ri-add-circle-line', 'neutral'],
    ['Created', 'Normal', 'ri-add-circle-line', 'neutral'],
    ['Odd', 'Normal', 'ri-information-line', 'neutral'],
    ['Unhealthy', 'Warning', 'ri-error-warning-line', 'warning'],
    ['ProvisioningFailed', 'Warning', 'ri-error-warning-line', 'error'],
    ['BackOff', 'Warning', 'ri-error-warning-line', 'error'],
    ['FailedScheduling', 'Warning', 'ri-error-warning-line', 'error'],
  ])('%s (%s): %s, %s', (reason, type, icon, tone) => {
    expect(eventLook({ reason, type: type as ProgressEvent['type'] })).toEqual({ icon, tone })
  })
})

describe('DeployStatus', () => {
  it('shows the chart, its publisher, the target, the three steps and what the release is getting on with', async () => {
    vi.useFakeTimers({ now: T0 })
    const f = stub([{ body: progress() }])
    mount({ status: 'running' })
    await tick(72_000)
    expect(screen.getAllByText('uptime-kuma')).toHaveLength(2)
    expect(screen.getByText('4.2.0')).toBeTruthy()
    expect(screen.getByText('· Uptime-Kuma')).toBeTruthy()
    expect(screen.getByLabelText('Verified publisher')).toBeTruthy()
    expect(screen.getByTestId('deploy-target').textContent).toBe('default/uptime-kuma')
    expect(stepOf('Request accepted').dataset.step).toBe('done')
    expect(stepOf('Deploying').dataset.step).toBe('active')
    expect(stepOf('Deploying').textContent).toContain('1 min 12 s')
    expect(stepOf('Ready').dataset.step).toBe('pending')
    expect(f).toHaveBeenCalledWith(PROGRESS, expect.objectContaining({ cache: 'no-store' }))
    expect(screen.getByText('uptime-kuma-6f9c-x2')).toBeTruthy()
    expect(screen.getByText('ContainerCreating')).toBeTruthy()
    expect(screen.getByText('0/1 ready')).toBeTruthy()
    expect(screen.getByText('4Gi · CephStoragePool')).toBeTruthy()
    expect(screen.getByText('Bound')).toBeTruthy()
    expect(screen.getByText('Pulling image "louislam/uptime-kuma:2.5.0"')).toBeTruthy()
    expect(screen.getAllByTestId('deploy-event').map(e => e.dataset.type)).toEqual(['Normal', 'Warning'])
    expect(screen.queryByRole('button', { name: 'Open the release' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Back to the chart' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Uninstall and back to the chart' })).toBeNull()
  })

  it('lays out the steps on one line, then Resources (pods and volumes, one line each), then Events (N) in their own scrolling block', async () => {
    vi.useFakeTimers({ now: T0 })
    stub([{ body: progress() }])
    mount({ status: 'running' })
    await tick(0)
    const steps = screen.getByRole('list')
    expect([...steps.querySelectorAll(':scope > li')].map(li => (li as HTMLElement).dataset.step)).toEqual(['done', 'active', 'pending'])
    const resources = screen.getByTestId('deploy-resources')
    const events = screen.getByTestId('deploy-events')
    expect(within(resources).getByRole('heading', { name: 'Resources' })).toBeTruthy()
    expect(within(events).getByRole('heading', { name: 'Events (2)' })).toBeTruthy()
    expect(steps.compareDocumentPosition(resources) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(resources.compareDocumentPosition(events) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    const pod = screen.getByTestId('deploy-pod')
    expect(within(pod).getByText('Pod')).toBeTruthy()
    expect(within(pod).getByText('uptime-kuma-6f9c-x2')).toBeTruthy()
    expect(within(pod).getByText('ContainerCreating')).toBeTruthy()
    expect(within(pod).getByText('0/1 ready')).toBeTruthy()
    const volume = screen.getByTestId('deploy-volume')
    expect(within(volume).getByText('Volume')).toBeTruthy()
    expect(within(volume).getByText('4Gi · CephStoragePool')).toBeTruthy()
    expect(within(volume).getByText('Bound')).toBeTruthy()
    // An event: its icon badge, then the reason (time on its right) and the message under them.
    const [first] = screen.getAllByTestId('deploy-event')
    expect(within(first).getByTestId('deploy-event-icon').dataset.icon).toBe('ri-download-2-line')
    expect(within(first).getByTestId('deploy-event-reason').textContent).toBe('Pulling')
    expect(within(first).getByTestId('deploy-event-message').textContent).toBe('Pulling image "louislam/uptime-kuma:2.5.0"')
  })

  it('events newest first whatever the order received; a failure is red, a Warning orange', async () => {
    vi.useFakeTimers({ now: T0 })
    stub([{ body: progress({ events: [
      { time: '2026-12-06T14:02:13Z', type: 'Normal', reason: 'Scheduled', message: 'Successfully assigned default/uptime-kuma' },
      { time: null, type: 'Normal', reason: 'Odd', message: 'no time' },
      { time: '2026-12-06T14:02:24Z', type: 'Warning', reason: 'FailedScheduling', message: '0/3 nodes are available' },
      { time: '2026-12-06T14:02:32Z', type: 'Normal', reason: 'Pulled', message: 'Container image already present on machine' },
    ] }) }])
    mount({ status: 'running' })
    await tick(0)
    const rows = screen.getAllByTestId('deploy-event')
    expect(rows.map(r => within(r).getByTestId('deploy-event-reason').textContent)).toEqual(['Pulled', 'FailedScheduling', 'Scheduled', 'Odd'])
    expect(rows.map(r => r.dataset.type)).toEqual(['Normal', 'Warning', 'Normal', 'Normal'])
    expect(rows.map(r => r.dataset.tone)).toEqual(['neutral', 'error', 'neutral', 'neutral'])
    expect(screen.getByRole('heading', { name: 'Events (4)' })).toBeTruthy()
  })

  it('the failure message sits right under the steps, before the resources', async () => {
    vi.useFakeTimers({ now: T0 })
    stub([{ body: progress() }])
    mount({ status: 'failed', error: 'pods "kuma-0" is forbidden: violates PodSecurity "restricted:latest"' }, { isUpgrade: true })
    await tick(0)
    const steps = screen.getByRole('list')
    const alert = screen.getByText('Failed').closest('[role="alert"]') as HTMLElement
    const resources = screen.getByTestId('deploy-resources')
    expect(steps.compareDocumentPosition(alert) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(alert.compareDocumentPosition(resources) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(within(alert).getByText('The namespace enforces a Pod Security policy that refuses this chart.')).toBeTruthy()
    expect(stepOf('Deployment failed').dataset.step).toBe('failed')
  })

  it('the elapsed time moves every second, on the browser\'s clock from the acceptance', async () => {
    vi.useFakeTimers({ now: T0 })
    stub([{ body: progress() }])
    mount({ status: 'queued' })
    await tick(0)
    expect(stepOf('Deploying').textContent).toContain('0 s')
    await tick(5_000)
    expect(stepOf('Deploying').textContent).toContain('5 s')
    await tick(1_000)
    expect(stepOf('Deploying').textContent).toContain('6 s')
    await tick(60_000)
    expect(stepOf('Deploying').textContent).toContain('1 min 6 s')
    expect(stepOf('Request accepted').textContent).toMatch(/\d{2}:\d{2}:\d{2}/)
  })

  it('running then succeeded: Ready turns green, Open the release hands the release over once', async () => {
    vi.useFakeTimers({ now: T0 })
    stub([{ body: progress() }])
    const h = mount({ status: 'running' })
    await tick(89_000)
    h.rerender({ status: 'succeeded' })
    await tick(0)
    expect(stepOf('Deployed').dataset.step).toBe('done')
    expect(stepOf('Deployed').textContent).toContain('1 min 29 s')
    expect(stepOf('Ready').dataset.step).toBe('done')
    expect(stepOf('Ready').textContent).not.toBe('Ready')
    const open = screen.getByRole('button', { name: 'Open the release' })
    fireEvent.click(open)
    fireEvent.click(open)
    expect(h.onOpen).toHaveBeenCalledTimes(1)
    // Nothing opens by itself; the duration stays where the end was seen.
    await tick(30_000)
    expect(h.onOpen).toHaveBeenCalledTimes(1)
    expect(stepOf('Deployed').textContent).toContain('1 min 29 s')
    fireEvent.click(screen.getByRole('button', { name: 'Close' }))
    expect(h.onClose).toHaveBeenCalledTimes(1)
  })

  it('running then failed: the step in red, Helm\'s message, the Pod Security hint; an install offers to uninstall', async () => {
    vi.useFakeTimers({ now: T0 + 10_000 })
    const f = stub([{ body: progress() }], { [HISTORY]: [OWN] })
    const h = mount({ status: 'running' })
    await tick(0)
    expect(f.mock.calls.some(([u]) => u === RELEASE)).toBe(false)
    h.rerender({ status: 'failed', error: 'pods "kuma-0" is forbidden: violates PodSecurity "restricted:latest"' })
    await tick(0)
    expect(stepOf('Deployment failed').dataset.step).toBe('failed')
    expect(stepOf('Ready').dataset.step).toBe('pending')
    expect(screen.getByText('Failed')).toBeTruthy()
    expect(screen.getByText(/violates PodSecurity "restricted:latest"/)).toBeTruthy()
    expect(screen.getByText('The namespace enforces a Pod Security policy that refuses this chart.')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Open the release' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Back to the chart' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Uninstall and back to the chart' })).toBeTruthy()
    expect(screen.queryByText(NAME_TAKEN)).toBeNull()
    expect(f.mock.calls.filter(([u]) => u === RELEASE)).toHaveLength(1)
    expect(h.onBack).not.toHaveBeenCalled()
  })

  it('a failed upgrade keeps a deployed revision: Back to the chart, nothing uninstalled', async () => {
    vi.useFakeTimers({ now: T0 })
    const f = stub([{ body: progress() }])
    const h = mount({ status: 'failed', error: 'timed out' }, { isUpgrade: true })
    await tick(0)
    expect(screen.queryByRole('button', { name: 'Uninstall and back to the chart' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Back to the chart' }))
    expect(h.onBack).toHaveBeenCalledTimes(1)
    expect(f.mock.calls.some(([u]) => String(u).endsWith('/uninstall'))).toBe(false)
    expect(f.mock.calls.some(([u]) => u === RELEASE)).toBe(false)
  })

  it('a failed install: the confirmation in the window, Confirm uninstalls, follows the operation, then the sheet', async () => {
    vi.useFakeTimers({ now: T0 })
    const f = stub([{ body: progress() }], {
      [HISTORY]: [OWN],
      [UNINSTALL]: [{ status: 202, body: { id: 'op-u', status: 'queued' } }],
      [OPERATION]: [{ body: { id: 'op-u', status: 'running' } }, { body: { id: 'op-u', status: 'succeeded' } }],
    })
    const h = mount({ status: 'failed', error: 'timed out' })
    await tick(0)
    fireEvent.click(screen.getByRole('button', { name: 'Uninstall and back to the chart' }))
    expect(screen.getByText('The failed release default/uptime-kuma will be uninstalled.')).toBeTruthy()
    expect(f.mock.calls.some(([u]) => String(u).endsWith('/uninstall'))).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await tick(0)
    const sent = f.mock.calls.find(([u, init]) => `${init?.method} ${u}` === UNINSTALL)!
    expect(JSON.parse(String(sent[1]!.body))).toEqual({ keepHistory: false })
    // Read when the failure showed, then again just before the uninstall.
    expect(f.mock.calls.filter(([u]) => u === RELEASE)).toHaveLength(2)
    expect(screen.getByText('Uninstalling…')).toBeTruthy()
    expect((screen.getByRole('button', { name: 'Uninstall and back to the chart' }) as HTMLButtonElement).disabled).toBe(true)
    expect(h.onBack).not.toHaveBeenCalled()
    await tick(2_000)
    expect(h.onBack).toHaveBeenCalledTimes(1)
    await tick(10_000)
    expect(h.onBack).toHaveBeenCalledTimes(1)
  })

  it('a failed install: Cancel leaves the release alone', async () => {
    vi.useFakeTimers({ now: T0 })
    const f = stub([{ body: progress() }], { [HISTORY]: [OWN] })
    const h = mount({ status: 'failed', error: 'timed out' })
    await tick(0)
    fireEvent.click(screen.getByRole('button', { name: 'Uninstall and back to the chart' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByText(/will be uninstalled/)).toBeNull()
    expect(screen.getByRole('button', { name: 'Uninstall and back to the chart' })).toBeTruthy()
    await tick(10_000)
    expect(f.mock.calls.some(([u]) => String(u).endsWith('/uninstall'))).toBe(false)
    expect(h.onBack).not.toHaveBeenCalled()
  })

  it('a failed install whose uninstall fails: Helm\'s message, the window stays, it can be tried again', async () => {
    vi.useFakeTimers({ now: T0 })
    stub([{ body: progress() }], {
      [HISTORY]: [OWN],
      [UNINSTALL]: [{ status: 202, body: { id: 'op-u', status: 'queued' } }],
      [OPERATION]: [{ body: { id: 'op-u', status: 'failed', error: 'uninstall: Release not loaded: timed out' } }],
    })
    const h = mount({ status: 'failed', error: 'timed out' })
    await tick(0)
    fireEvent.click(screen.getByRole('button', { name: 'Uninstall and back to the chart' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await tick(0)
    expect(screen.getByText('Uninstall failed')).toBeTruthy()
    expect(screen.getByText('uninstall: Release not loaded: timed out')).toBeTruthy()
    expect(h.onBack).not.toHaveBeenCalled()
    expect((screen.getByRole('button', { name: 'Uninstall and back to the chart' }) as HTMLButtonElement).disabled).toBe(false)
  })

  it('a refused uninstall says why in the view\'s words (a missing right as such); a lost one says so; a release already gone gives the sheet back', async () => {
    vi.useFakeTimers({ now: T0 })
    stub([{ body: progress() }], {
      [HISTORY]: [OWN],
      [UNINSTALL]: [
        { status: 409, body: { error: 'release_busy', message: 'busy at 10.0.0.1' } },
        { status: 502, body: { error: 'unreachable' } },
        { status: 403, body: { error: 'Permission denied: k8s.manage' } },
        { status: 403, body: { error: 'forbidden' } },
      ],
    })
    let h = mount({ status: 'failed', error: 'x' })
    await tick(0)
    fireEvent.click(screen.getByRole('button', { name: 'Uninstall and back to the chart' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await tick(0)
    expect(screen.getByText('An operation is already running on this release.')).toBeTruthy()
    expect(screen.queryByText(/10\.0\.0\.1/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Uninstall and back to the chart' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await tick(0)
    expect(screen.getByText('The cluster could not be reached.')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: 'Uninstall and back to the chart' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await tick(0)
    expect(screen.getByText('You do not have the right to uninstall this release (k8s.manage).')).toBeTruthy()
    expect(screen.queryByText(/Permission denied/)).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Uninstall and back to the chart' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await tick(0)
    expect(screen.getByText('The cluster credential may not read secrets.')).toBeTruthy()
    expect(h.onBack).not.toHaveBeenCalled()

    cleanup()
    stub([{ body: progress() }], { [HISTORY]: [OWN], [UNINSTALL]: [{ status: 202, body: { id: 'op-u' } }], [OPERATION]: [{ status: 404, body: { error: 'not_found' } }] })
    h = mount({ status: 'failed', error: 'x' })
    await tick(0)
    fireEvent.click(screen.getByRole('button', { name: 'Uninstall and back to the chart' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await tick(0)
    expect(screen.getByText('The state of the operation is no longer known. Look for the release in the list.')).toBeTruthy()
    expect(h.onBack).not.toHaveBeenCalled()

    cleanup()
    stub([{ body: progress() }], { [HISTORY]: [OWN], [UNINSTALL]: [{ status: 404, body: { error: 'not_found' } }] })
    h = mount({ status: 'failed', error: 'x' })
    await tick(0)
    fireEvent.click(screen.getByRole('button', { name: 'Uninstall and back to the chart' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await tick(0)
    expect(h.onBack).toHaveBeenCalledTimes(1)
  })

  it('a release of this name that is not the install\'s own (deployed, or several revisions): no uninstall, Back to the chart and why', async () => {
    for (const history of [DEPLOYED, TWO]) {
      vi.useFakeTimers({ now: T0 })
      const f = stub([{ body: progress() }], { [HISTORY]: [history] })
      const h = mount({ status: 'failed', error: 'cannot re-use a name that is still in use' })
      await tick(0)
      expect(screen.queryByRole('button', { name: 'Uninstall and back to the chart' })).toBeNull()
      expect(screen.getByText(NAME_TAKEN)).toBeTruthy()
      fireEvent.click(screen.getByRole('button', { name: 'Back to the chart' }))
      expect(h.onBack).toHaveBeenCalledTimes(1)
      expect(f.mock.calls.some(([u]) => String(u).endsWith('/uninstall'))).toBe(false)
      cleanup()
      vi.useRealTimers()
    }
  })

  it('the release changes hands between the failure and Confirm: nothing is uninstalled, the button goes, the reason shows', async () => {
    vi.useFakeTimers({ now: T0 })
    const f = stub([{ body: progress() }], { [HISTORY]: [OWN, DEPLOYED] })
    const h = mount({ status: 'failed', error: 'timed out' })
    await tick(0)
    fireEvent.click(screen.getByRole('button', { name: 'Uninstall and back to the chart' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await tick(0)
    expect(f.mock.calls.filter(([u]) => u === RELEASE)).toHaveLength(2)
    expect(f.mock.calls.some(([u]) => String(u).endsWith('/uninstall'))).toBe(false)
    expect(screen.queryByRole('button', { name: 'Uninstall and back to the chart' })).toBeNull()
    expect(screen.getByText(NAME_TAKEN)).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Back to the chart' })).toBeTruthy()
    expect(h.onBack).not.toHaveBeenCalled()
  })

  it('a release gone, or a history that cannot be read: Back to the chart, nothing uninstalled; gone before Confirm gives the sheet back', async () => {
    vi.useFakeTimers({ now: T0 })
    stub([{ body: progress() }], { [HISTORY]: [{ status: 404, body: { error: 'not_found' } }] })
    let h = mount({ status: 'failed', error: 'x' })
    await tick(0)
    expect(screen.queryByRole('button', { name: 'Uninstall and back to the chart' })).toBeNull()
    expect(screen.queryByText(NAME_TAKEN)).toBeNull()
    expect(screen.getByRole('button', { name: 'Back to the chart' })).toBeTruthy()

    cleanup()
    stub([{ body: progress() }], { [HISTORY]: [{ status: 502, body: { error: 'unreachable' } }] })
    h = mount({ status: 'failed', error: 'x' })
    await tick(0)
    expect(screen.queryByRole('button', { name: 'Uninstall and back to the chart' })).toBeNull()
    expect(screen.getByText('The cluster could not be reached.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Back to the chart' })).toBeTruthy()

    cleanup()
    const f = stub([{ body: progress() }], { [HISTORY]: [OWN, { status: 404, body: { error: 'not_found' } }] })
    h = mount({ status: 'failed', error: 'x' })
    await tick(0)
    fireEvent.click(screen.getByRole('button', { name: 'Uninstall and back to the chart' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await tick(0)
    expect(h.onBack).toHaveBeenCalledTimes(1)
    expect(f.mock.calls.some(([u]) => String(u).endsWith('/uninstall'))).toBe(false)
  })

  it('the network down: a history not read gives Back to the chart; an uninstall not sent says the request failed', async () => {
    vi.useFakeTimers({ now: T0 })
    stub([{ body: progress() }], { [HISTORY]: [new Error('offline')] })
    mount({ status: 'failed', error: 'x' })
    await tick(0)
    expect(screen.getByText('The cluster could not be reached.')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Back to the chart' })).toBeTruthy()

    cleanup()
    stub([{ body: progress() }], { [HISTORY]: [OWN], [UNINSTALL]: [new Error('offline')] })
    const h = mount({ status: 'failed', error: 'x' })
    await tick(0)
    fireEvent.click(screen.getByRole('button', { name: 'Uninstall and back to the chart' }))
    fireEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    await tick(0)
    expect(screen.getByText('The request failed.')).toBeTruthy()
    expect(h.onBack).not.toHaveBeenCalled()
  })

  it('the live region says the step reached, never the running clock', async () => {
    vi.useFakeTimers({ now: T0 })
    stub([{ body: progress() }])
    const h = mount({ status: 'running' })
    await tick(0)
    const live = screen.getByRole('status')
    expect(live.getAttribute('aria-live')).toBe('polite')
    expect(live.textContent).toBe('Deploying')
    await tick(3_000)
    expect(live.textContent).toBe('Deploying')
    expect(stepOf('Deploying').textContent).toContain('3 s')
    expect(stepOf('Deploying').closest('[aria-live]')).toBeNull()
    h.rerender({ status: 'succeeded' })
    await tick(0)
    expect(screen.getByRole('status').textContent).toBe('Deployed. Ready')
  })

  it('a part the cluster refused: the discreet line names it, the other sections stay', async () => {
    vi.useFakeTimers({ now: T0 })
    stub([{ body: progress({ events: [], unread: ['events', 'manifest', 'bogus'] }) }])
    mount({ status: 'running' })
    await tick(0)
    expect(screen.getByText('Not read from the cluster: events and release manifest.')).toBeTruthy()
    expect(screen.getByText('uptime-kuma-6f9c-x2')).toBeTruthy()
    expect(screen.getByText('4Gi · CephStoragePool')).toBeTruthy()
    expect(screen.queryByText(/the last one known is shown/)).toBeNull()
  })

  it('unmounted during a read: the read in flight is aborted and nothing is asked after', async () => {
    vi.useFakeTimers({ now: T0 })
    const signals: AbortSignal[] = []
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      signals.push(init!.signal!)
      return new Promise((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
      })
    })
    vi.stubGlobal('fetch', fetchMock)
    const view = renderWithProviders(
      <DeployStatus clusterId="c1" op={{ status: 'running' }} chart="uptime-kuma" version="4.2.0" target={{ namespace: 'default', release: 'uptime-kuma' }} isUpgrade={false} onClose={vi.fn()} onOpen={vi.fn()} onBack={vi.fn()} />,
    )
    await tick(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(signals[0].aborted).toBe(false)
    view.unmount()
    expect(signals[0].aborted).toBe(true)
    await tick(PROGRESS_POLL_MS * 5)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('an operation no longer known: the warning, the state unknown, nothing to open', async () => {
    vi.useFakeTimers({ now: T0 })
    stub([{ body: progress() }])
    mount({ status: 'lost' })
    await tick(0)
    expect(screen.getByText('The state of the operation is no longer known. Look for the release in the list.')).toBeTruthy()
    expect(stepOf('Deployment state unknown').dataset.step).toBe('unknown')
    expect(screen.queryByRole('button', { name: 'Open the release' })).toBeNull()
  })

  it('reads every 5 s while the operation runs, once more at its end, then never again', async () => {
    vi.useFakeTimers({ now: T0 })
    const f = stub([{ body: progress() }])
    const h = mount({ status: 'running' })
    await tick(0)
    expect(f).toHaveBeenCalledTimes(1)
    await tick(PROGRESS_POLL_MS - 1)
    expect(f).toHaveBeenCalledTimes(1)
    await tick(1)
    expect(f).toHaveBeenCalledTimes(2)
    await tick(PROGRESS_POLL_MS)
    expect(f).toHaveBeenCalledTimes(3)
    h.rerender({ status: 'succeeded' })
    await tick(0)
    expect(f).toHaveBeenCalledTimes(4)
    await tick(PROGRESS_POLL_MS * 10)
    expect(f).toHaveBeenCalledTimes(4)
  })

  it('a failed read keeps the last data with a discreet line; the operation is still followed', async () => {
    vi.useFakeTimers({ now: T0 })
    stub([{ body: progress() }, { status: 502, body: { error: 'unreachable' } }, new Error('offline'), { body: progress({ pods: [] }) }])
    mount({ status: 'running' })
    await tick(0)
    expect(screen.queryByText(/could not be read/)).toBeNull()
    await tick(PROGRESS_POLL_MS)
    expect(screen.getByText('The state of the cluster could not be read; the last one known is shown.')).toBeTruthy()
    expect(screen.getByText('uptime-kuma-6f9c-x2')).toBeTruthy()
    expect(stepOf('Deploying').dataset.step).toBe('active')
    await tick(PROGRESS_POLL_MS)
    expect(screen.getByText('uptime-kuma-6f9c-x2')).toBeTruthy()
    await tick(PROGRESS_POLL_MS)
    expect(screen.queryByText(/could not be read/)).toBeNull()
    expect(screen.getByText('No pod yet')).toBeTruthy()
  })

  it('a first read that fails: only the discreet line', async () => {
    vi.useFakeTimers({ now: T0 })
    stub([{ status: 403, body: null }])
    mount({ status: 'running' })
    await tick(0)
    expect(screen.getByText('The state of the cluster could not be read; the last one known is shown.')).toBeTruthy()
    expect(screen.queryByText('Resources')).toBeNull()
    expect(screen.queryByTestId('deploy-events')).toBeNull()
  })

  it('a release not written yet: no pod, no volume, no event; many pods are counted past the first ten', async () => {
    vi.useFakeTimers({ now: T0 })
    stub([{ body: { pods: [], volumes: [], events: [] } }])
    mount({ status: 'queued' })
    await tick(0)
    expect(screen.getByText('No pod yet')).toBeTruthy()
    expect(screen.getByText('No volume')).toBeTruthy()
    expect(screen.getByText('No event yet')).toBeTruthy()
    cleanup()
    const pods: ProgressPod[] = Array.from({ length: PODS_SHOWN + 3 }, (_, i) => ({ name: `kuma-${String(i).padStart(2, '0')}`, phase: 'Running', ready: 1, total: 1, reason: null }))
    pods.push({ name: 'kuma-zz', phase: 'Running', ready: 0, total: 1, reason: 'CrashLoopBackOff' })
    stub([{ body: progress({ pods, volumes: [{ name: 'v', size: null, storageClass: null, phase: 'Lost' }], events: [{ time: null, type: 'Normal', reason: 'Odd', message: 'no time' }] }) }])
    mount({ status: 'running' })
    await tick(0)
    expect(screen.getAllByTestId('deploy-pod')).toHaveLength(PODS_SHOWN)
    expect(screen.getByTestId('deploy-more-pods').textContent).toBe('+ 4 more pods')
    expect(screen.getByText('Lost')).toBeTruthy()
    expect(screen.getByText('no time')).toBeTruthy()
  })
})
