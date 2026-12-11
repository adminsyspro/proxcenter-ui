/**
 * Component tests for MigrateVmDialog.tsx — HA resource affinity pre-check (#674).
 *
 * Strategy: render the dialog open on the Local migration tab, seed every MSW
 * endpoint fired on open (nodes, VM config, storages, HA), then assert the
 * affinity-conflict UI: node badge, alert severity, Migrate button gating,
 * recommended-node star placement, positive-affinity notice.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { act, cleanup, within } from '@testing-library/react'
import {
  renderWithProviders,
  screen,
  waitFor,
  fireEvent,
} from '@/__tests__/setup/renderWithProviders'
import { server, http, HttpResponse } from '@/__tests__/setup/msw-server'

import { MigrateVmDialog, mergeCapture } from './MigrateVmDialog'
import type { CcmPrereqCapture } from '@/lib/migration/ccm-prereqs.types'
import { crossClusterMigrate } from '@/lib/migration/crossClusterMigrate'

const { useLicenseMock } = vi.hoisted(() => ({ useLicenseMock: vi.fn() }))
vi.mock('@/contexts/LicenseContext', () => ({
  useLicense: () => useLicenseMock(),
  Features: { CROSS_CLUSTER_MIGRATION: 'cross_cluster_migration' },
}))

const CONN_ID = 'conn-1'
const CURRENT_NODE = 'pve1'
const VMID = '100'

// pve2 scores far better than pve3 (cpuFree*0.4 + memFree*0.6), so the dialog
// auto-selects pve2 on load — which is exactly where the conflicting peer runs.
const nodesFixture = [
  { node: 'pve1', status: 'online', cpu: 0.1, maxcpu: 16, mem: 20e9, maxmem: 100e9 },
  { node: 'pve2', status: 'online', cpu: 0.05, maxcpu: 16, mem: 10e9, maxmem: 100e9 },
  { node: 'pve3', status: 'online', cpu: 0.6, maxcpu: 16, mem: 80e9, maxmem: 100e9 },
]

const sharedStorages = [
  { storage: 'ceph', type: 'rbd', shared: 1, content: 'images,rootdir', avail: 1e12, total: 2e12 },
]

const haStatus = (peerState: string) => [
  { id: 'quorum', type: 'quorum', node: 'pve1' },
  { id: 'service:vm:100', type: 'service', sid: 'vm:100', node: 'pve1', state: 'started' },
  { id: 'service:vm:200', type: 'service', sid: 'vm:200', node: 'pve2', state: peerState },
  { id: 'service:ct:300', type: 'service', sid: 'ct:300', node: 'pve3', state: 'started' },
]

const negativeRule = { rule: 'keep-apart', type: 'resource-affinity', affinity: 'negative', resources: 'vm:100,vm:200' }
const positiveRule = { rule: 'keep-together', type: 'resource-affinity', affinity: 'positive', resources: 'vm:100,ct:300' }

function seedHandlers({
  haResources = [{ sid: 'vm:100', state: 'started' }, { sid: 'vm:200', state: 'started' }],
  rules = [] as any[],
  status = [] as any[],
} = {}) {
  server.use(
    http.get(`*/api/v1/connections/${CONN_ID}/nodes`, () =>
      HttpResponse.json({ data: nodesFixture }),
    ),
    http.get(`*/api/v1/connections/${CONN_ID}/guests/qemu/${CURRENT_NODE}/${VMID}/config`, () =>
      HttpResponse.json({ data: { scsi0: 'ceph:vm-100-disk-0,size=10G', cpu: 'x86-64-v2-AES' } }),
    ),
    http.get(`*/api/v1/connections/${CONN_ID}/nodes/:node/storages`, () =>
      HttpResponse.json({ data: sharedStorages }),
    ),
    http.get(`*/api/v1/connections/${CONN_ID}/ha`, () =>
      HttpResponse.json({
        data: {
          resources: haResources,
          groups: [],
          rules,
          status,
          pveVersion: '9.0.3',
          majorVersion: 9,
          rulesSupported: true,
        },
      }),
    ),
  )
}

function makeProps() {
  return {
    open: true,
    onClose: vi.fn(),
    onMigrate: vi.fn().mockResolvedValue(undefined),
    connId: CONN_ID,
    currentNode: CURRENT_NODE,
    vmName: 'web',
    vmid: VMID,
    vmStatus: 'running',
    vmType: 'qemu' as const,
    isCluster: true,
  }
}

async function waitForNodesLoaded() {
  // A node name can show twice: its row, and the route line once it is picked.
  await screen.findAllByText('pve2')
  await screen.findAllByText('pve3')
}

beforeEach(() => {
  useLicenseMock.mockReturnValue({ hasFeature: () => false, loading: false })
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('MigrateVmDialog - HA negative affinity conflict (running peer)', () => {
  beforeEach(() => {
    seedHandlers({ rules: [negativeRule, positiveRule], status: haStatus('started') })
  })

  it('flags the conflicting node, blocks Migrate and moves the recommendation', async () => {
    renderWithProviders(<MigrateVmDialog {...makeProps()} />)
    await waitForNodesLoaded()

    // pve2 is auto-selected (best score) and hosts vm:200 -> blocking alert
    await screen.findByText('HA affinity conflict')
    expect(
      screen.getByText(/vm:200 is running on pve2 and rule "keep-apart"/),
    ).toBeInTheDocument()

    // Shield badge on the conflicting node row + alert icon
    await waitFor(() => {
      expect(document.querySelectorAll('.ri-shield-cross-line').length).toBeGreaterThanOrEqual(2)
    })

    // Migrate is blocked while the peer runs on the selected node
    expect(screen.getByRole('button', { name: /migrate/i })).toBeDisabled()

    // The recommended star skips the conflicting node: it sits on pve3's row
    const star = document.querySelector('.ri-star-fill')
    expect(star).not.toBeNull()
    let el: HTMLElement | null = star as HTMLElement
    while (el && !el.textContent?.includes('pve3')) el = el.parentElement
    expect(el?.textContent).toContain('pve3')
    expect(el?.textContent).not.toContain('pve2')
  })

  it('shows the positive-affinity co-migration notice', async () => {
    renderWithProviders(<MigrateVmDialog {...makeProps()} />)
    await waitForNodesLoaded()

    expect(
      await screen.findByText(/positive HA affinity with ct:300/),
    ).toBeInTheDocument()
  })

  it('selecting a conflict-free node clears the alert and unblocks Migrate', async () => {
    renderWithProviders(<MigrateVmDialog {...makeProps()} />)
    await waitForNodesLoaded()
    await screen.findByText('HA affinity conflict')

    fireEvent.click(screen.getAllByText('pve3').at(-1) as HTMLElement)

    await waitFor(() => {
      expect(screen.queryByText('HA affinity conflict')).not.toBeInTheDocument()
    })
    expect(screen.getByRole('button', { name: /migrate/i })).not.toBeDisabled()
  })
})

describe('MigrateVmDialog - HA negative affinity with a stopped peer', () => {
  beforeEach(() => {
    seedHandlers({ rules: [negativeRule], status: haStatus('stopped') })
  })

  it('warns without blocking the migration', async () => {
    renderWithProviders(<MigrateVmDialog {...makeProps()} />)
    await waitForNodesLoaded()

    await screen.findByText('HA affinity conflict')
    expect(screen.getByText(/currently not running/)).toBeInTheDocument()

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /migrate/i })).not.toBeDisabled()
    })
  })
})

describe('MigrateVmDialog - live choice (#1392)', () => {
  it('offers a VM the live switch', async () => {
    seedHandlers({})
    renderWithProviders(<MigrateVmDialog {...makeProps()} />)
    await waitForNodesLoaded()

    const row = screen.getByTestId('migrate-online-local')
    expect(within(row).getByText('Online migration (no interruption)')).toBeInTheDocument()
    expect(within(row).getByLabelText('Online migration (no interruption)')).toBeChecked()
  })

  it('tells a running container it will be restarted, never that it stays up', async () => {
    seedHandlers({})
    renderWithProviders(<MigrateVmDialog {...makeProps()} vmType="lxc" />)
    await waitForNodesLoaded()

    const row = screen.getByTestId('migrate-online-local')
    expect(within(row).getByText('Restart migration (short interruption)')).toBeInTheDocument()
    expect(within(row).queryByText('The VM will stay active during migration')).not.toBeInTheDocument()
  })

  it('shows the switch off for a stopped guest', async () => {
    seedHandlers({})
    renderWithProviders(<MigrateVmDialog {...makeProps()} vmStatus="stopped" />)
    await waitForNodesLoaded()

    const input = within(screen.getByTestId('migrate-online-local')).getByLabelText('Online migration (no interruption)')
    expect(input).not.toBeChecked()
    expect(input).toBeDisabled()
  })
})

describe('MigrateVmDialog - no affinity involvement', () => {
  it('renders nothing affinity-related for a non-HA guest', async () => {
    seedHandlers({ haResources: [{ sid: 'vm:999', state: 'started' }], rules: [negativeRule], status: haStatus('started') })
    renderWithProviders(<MigrateVmDialog {...makeProps()} />)
    await waitForNodesLoaded()

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /migrate/i })).not.toBeDisabled()
    })
    expect(screen.queryByText('HA affinity conflict')).not.toBeInTheDocument()
    expect(document.querySelector('.ri-shield-cross-line')).toBeNull()
  })

  it('renders nothing affinity-related for an HA guest without rules (PVE 8)', async () => {
    seedHandlers({ rules: [], status: [] })
    renderWithProviders(<MigrateVmDialog {...makeProps()} />)
    await waitForNodesLoaded()

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /migrate/i })).not.toBeDisabled()
    })
    expect(screen.queryByText('HA affinity conflict')).not.toBeInTheDocument()
    expect(document.querySelector('.ri-shield-cross-line')).toBeNull()
  })
})

describe('MigrateVmDialog - target storage applies to local disks only (roadmap#193)', () => {
  function seedDisks(config: Record<string, string>) {
    seedHandlers({ haResources: [{ sid: 'vm:999', state: 'started' }] })
    server.use(
      http.get(`*/api/v1/connections/${CONN_ID}/guests/qemu/${CURRENT_NODE}/${VMID}/config`, () =>
        HttpResponse.json({ data: { ...config, cpu: 'x86-64-v2-AES' } }),
      ),
    )
  }

  it('offers no target storage for a VM on shared storage only, lists its disks as staying, and sends none', async () => {
    seedDisks({
      scsi0: 'ceph:vm-100-disk-0,size=10G',
      efidisk0: 'ceph:vm-100-disk-1,efitype=4m,size=1M',
      tpmstate0: 'ceph:vm-100-disk-2,size=4M,version=v2.0',
    })
    const props = makeProps()
    renderWithProviders(<MigrateVmDialog {...props} />)
    await waitForNodesLoaded()

    const notice = await screen.findByTestId('migrate-shared-disks')
    expect(within(notice).getByText('Disks on shared storage stay where they are')).toBeInTheDocument()
    for (const id of ['scsi0', 'efidisk0', 'tpmstate0']) {
      expect(within(notice).getByText(new RegExp(`^${id}: ceph `))).toBeInTheDocument()
    }
    expect(screen.queryByText('Target storage:')).not.toBeInTheDocument()

    const migrate = screen.getByRole('button', { name: /migrate/i })
    await waitFor(() => expect(migrate).not.toBeDisabled())
    fireEvent.click(migrate)

    await waitFor(() => expect(props.onMigrate).toHaveBeenCalled())
    const [, , targetStorage, withLocalDisks] = props.onMigrate.mock.calls[0]
    expect(targetStorage).toBeUndefined()
    expect(withLocalDisks).toBe(false)
  })

  it('offers the target storage for the local disks and still names the shared ones', async () => {
    seedDisks({
      scsi0: 'ceph:vm-100-disk-0,size=10G',
      scsi1: 'local-lvm:vm-100-disk-3,size=20G',
    })
    renderWithProviders(<MigrateVmDialog {...makeProps()} />)
    await waitForNodesLoaded()

    expect(await screen.findByText('Target storage:')).toBeInTheDocument()
    expect(screen.getByText('Applies to the local disks only')).toBeInTheDocument()
    const notice = screen.getByTestId('migrate-shared-disks')
    expect(within(notice).getByText(/^scsi0: ceph /)).toBeInTheDocument()
    expect(within(notice).queryByText(/scsi1/)).not.toBeInTheDocument()
    // "Keep current" names the storage of the local disk, not the shared one.
    expect(screen.getByText('Keep: local-lvm')).toBeInTheDocument()
  })

  it('ignores a CD-ROM drive: a local ISO is not a disk to move', async () => {
    seedDisks({
      scsi0: 'ceph:vm-100-disk-0,size=10G',
      ide2: 'local:iso/debian-13.iso,media=cdrom,size=700M',
      ide0: 'none,media=cdrom',
    })
    renderWithProviders(<MigrateVmDialog {...makeProps()} />)
    await waitForNodesLoaded()

    const notice = await screen.findByTestId('migrate-shared-disks')
    expect(within(notice).getByText(/^scsi0: ceph /)).toBeInTheDocument()
    expect(screen.queryByText(/ide2/)).not.toBeInTheDocument()
    expect(screen.queryByText('Target storage:')).not.toBeInTheDocument()
  })
})

describe('MigrateVmDialog - target storage PVE would drop (#1402)', () => {
  const STORAGE_CHECK_URL = `*/api/v1/connections/${CONN_ID}/guests/qemu/${CURRENT_NODE}/${VMID}/migrate/storage-check`

  /** An HA-managed VM with one local disk, and the storage check answering `plan`. */
  function seedPlan(plan: unknown, status = 200) {
    const asked: string[] = []
    seedHandlers({ haResources: [{ sid: 'vm:100', state: 'started' }] })
    server.use(
      http.get(`*/api/v1/connections/${CONN_ID}/guests/qemu/${CURRENT_NODE}/${VMID}/config`, () =>
        HttpResponse.json({ data: { scsi1: 'local-lvm:vm-100-disk-3,size=20G', cpu: 'x86-64-v2-AES' } }),
      ),
      http.get(STORAGE_CHECK_URL, ({ request }) => {
        asked.push(new URL(request.url).search)
        return status === 200 ? HttpResponse.json({ data: plan }) : HttpResponse.json({ error: 'pve down' }, { status })
      }),
    )
    return asked
  }

  async function pickCeph() {
    await screen.findByText('Target storage:')
    fireEvent.mouseDown(await screen.findByRole('combobox'))
    fireEvent.click(await screen.findByRole('option', { name: /ceph/ }))
  }

  it('asks nothing while the disks keep their storage', async () => {
    const asked = seedPlan({ kind: 'direct' })
    renderWithProviders(<MigrateVmDialog {...makeProps()} />)
    await waitForNodesLoaded()
    await screen.findByText('Target storage:')

    await waitFor(() => expect(screen.getByRole('button', { name: /migrate/i })).not.toBeDisabled())
    expect(asked).toEqual([])
  })

  it('says the disks are moved first for an HA guest, and hands them to the migration', async () => {
    const asked = seedPlan({ kind: 'move-first', disks: [{ id: 'scsi1', volid: 'local-lvm:vm-100-disk-3' }] })
    const props = makeProps()
    renderWithProviders(<MigrateVmDialog {...props} />)
    await waitForNodesLoaded()
    await pickCeph()

    const notice = await screen.findByTestId('migrate-storage-move-first')
    expect(within(notice).getByText('HA guest: disks moved to ceph before the migration')).toBeInTheDocument()
    expect(within(notice).getByText('scsi1: local-lvm:vm-100-disk-3')).toBeInTheDocument()
    expect(asked).toEqual(['?target=pve2&targetstorage=ceph'])

    const migrate = screen.getByRole('button', { name: /migrate/i })
    await waitFor(() => expect(migrate).not.toBeDisabled())
    fireEvent.click(migrate)

    await waitFor(() => expect(props.onMigrate).toHaveBeenCalled())
    expect(props.onMigrate.mock.calls[0]).toEqual(['pve2', true, 'ceph', true, ['scsi1']])
  })

  it('refuses the migration with the reason when the storage cannot be honoured', async () => {
    seedPlan({ kind: 'blocked', reason: 'replicated', volids: ['local-lvm:vm-100-disk-3'] })
    renderWithProviders(<MigrateVmDialog {...makeProps()} />)
    await waitForNodesLoaded()
    await pickCeph()

    const notice = await screen.findByTestId('migrate-storage-blocked')
    expect(within(notice).getByText('Replicated disks stay on their storage')).toBeInTheDocument()
    expect(within(notice).getByText('local-lvm:vm-100-disk-3')).toBeInTheDocument()
    expect(within(notice).getByText(/Remove the job to change storage/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /migrate/i })).toBeDisabled()
  })

  it('migrates as asked when PVE applies the storage itself', async () => {
    seedPlan({ kind: 'direct' })
    const props = makeProps()
    renderWithProviders(<MigrateVmDialog {...props} />)
    await waitForNodesLoaded()
    await pickCeph()

    const migrate = screen.getByRole('button', { name: /migrate/i })
    await waitFor(() => expect(migrate).not.toBeDisabled())
    fireEvent.click(migrate)

    await waitFor(() => expect(props.onMigrate).toHaveBeenCalled())
    expect(props.onMigrate.mock.calls[0]).toEqual(['pve2', true, 'ceph', true, undefined])
    expect(screen.queryByTestId('migrate-storage-move-first')).not.toBeInTheDocument()
  })

  it('leaves the verdict to the migrate route when the check fails', async () => {
    seedPlan(null, 500)
    const props = makeProps()
    renderWithProviders(<MigrateVmDialog {...props} />)
    await waitForNodesLoaded()
    await pickCeph()

    const migrate = screen.getByRole('button', { name: /migrate/i })
    await waitFor(() => expect(migrate).not.toBeDisabled())
    fireEvent.click(migrate)

    await waitFor(() => expect(props.onMigrate).toHaveBeenCalled())
    expect(props.onMigrate.mock.calls[0][4]).toBeUndefined()
  })
})


const REMOTE_CONN_ID = 'conn-2'
const REMOTE_MIGRATE_URL = `*/api/v1/connections/${CONN_ID}/guests/qemu/${CURRENT_NODE}/${VMID}/remote-migrate`
const haBlocker = {
  type: 'error', code: 'HA_ENABLED', message: 'HA must be removed',
  remediation: { kind: 'ha', sid: 'vm:100', state: 'started', reversible: true },
}
const replicationBlocker = {
  type: 'error', code: 'REPLICATION_CONFIGURED', message: 'Replication must be removed',
  remediation: { kind: 'replication', jobs: [{ id: '100-0', target: 'pve2' }], reversible: true },
}
const siteRecoveryAdvisory = {
  type: 'warning', code: 'SITE_RECOVERY_JOB',
  message: 'VM is covered by ProxCenter replication job "DR nightly"',
  siteRecovery: { id: 'job-1', name: 'DR nightly', otherVmids: [101, 102], byTag: false },
}
// A target-side check: its values ride in `context` so the row can show them
// under its own label, in the reader's language.
const vmidCollision = {
  type: 'warning', code: 'VMID_EXISTS_ON_TARGET',
  message: 'VMID 100 already exists on target cluster',
  context: { vmid: '100', node: 'remote1' },
}
const snapshotsBlocker = {
  type: 'error', code: 'SNAPSHOTS_PRESENT', message: 'Snapshots must be removed',
  remediation: { kind: 'snapshots', names: ['before-upgrade', 'release-2026'], reversible: false },
}
// Lab 26/11: PVE-DR 9.3.1 (qemu-server 9.2.24) to PVE-PROD 9.2 (qemu-server 9.2.15).
const tunnelBlocker = {
  type: 'error', code: 'TARGET_TUNNEL_TOO_OLD', message: 'The target cluster must be upgraded to Proxmox VE 9.3 first',
  context: { pkg: 'qemu-server', source: '9.2.24', target: '9.2.15', required: '9.2.21' },
}
const haCapture: CcmPrereqCapture = {
  ha: { sid: 'vm:100', state: 'stopped', group: 'production' },
  replication: [], snapshotsDeleted: [],
}
const replicationCapture: CcmPrereqCapture = {
  ha: null,
  replication: [{ id: '100-0', guest: 100, target: 'pve2', schedule: '*/15' }],
  snapshotsDeleted: [],
}

function seedPrereqHandlers({
  issues = [haBlocker] as any[],
  capture = haCapture,
  storageType = 'zfspool',
  remoteNodes = ['remote1', 'remote2'],
  pendingJobs = [] as string[],
  prepareStatus = 200,
} = {}) {
  seedHandlers({ haResources: issues.some(issue => issue.remediation?.kind === 'ha') ? [{ sid: 'vm:100', state: 'started' }] : [] })
  let currentIssues = issues
  const check = vi.fn(() => ({ issues: currentIssues }))
  const prepare = vi.fn(async (payload: Record<string, unknown>) => {
    if (prepareStatus === 200) {
      currentIssues = currentIssues.filter(issue => {
        if (!issue.remediation) return true
        if (issue.remediation.kind === 'ha') return !payload.removeHa
        if (issue.remediation.kind === 'replication') return !payload.removeReplication || pendingJobs.length > 0
        return !payload.removeSnapshots
      })
    }
    return {
      success: prepareStatus === 200,
      error: prepareStatus === 200 ? undefined : 'Preparation partially failed',
      capture,
      cleared: { ha: !!payload.removeHa, replicationJobs: [], snapshots: payload.removeSnapshots || [] },
      pending: { replicationJobs: pendingJobs },
      warnings: [],
    }
  })
  server.use(
    http.get('*/api/v1/connections', () => HttpResponse.json({ data: [
      { id: CONN_ID, type: 'pve', sshEnabled: true, sshConfigured: true },
      { id: REMOTE_CONN_ID, type: 'pve', name: 'Remote cluster', baseUrl: 'https://remote', hosts: remoteNodes },
    ] })),
    http.get(`*/api/v1/connections/${REMOTE_CONN_ID}/nodes`, () => HttpResponse.json({
      data: remoteNodes.map(node => ({ node, status: 'online' })),
    })),
    http.get(`*/api/v1/connections/${REMOTE_CONN_ID}/nodes/:node/storages`, () => HttpResponse.json({
      data: [{ storage: 'target-storage', type: storageType, content: 'images' }],
    })),
    http.get(`*/api/v1/connections/${REMOTE_CONN_ID}/nodes/:node/network`, () => HttpResponse.json({
      data: [{ iface: 'vmbr0', type: 'bridge' }],
    })),
    http.get(`${REMOTE_MIGRATE_URL}/prepare`, () => HttpResponse.json({
      ha: currentIssues.some(i => i.remediation?.kind === 'ha')
        ? { sid: 'vm:100', state: 'started' }
        : null,
      replication: currentIssues.find(i => i.remediation?.kind === 'replication')?.remediation.jobs || [],
      snapshots: currentIssues.find(i => i.remediation?.kind === 'snapshots')?.remediation.names || [],
      siteRecoveryJobs: currentIssues.filter(i => i.siteRecovery).map(i => i.siteRecovery),
    })),
    http.post(`${REMOTE_MIGRATE_URL}/check`, () => HttpResponse.json(check())),
    http.post(`${REMOTE_MIGRATE_URL}/prepare`, async ({ request }) =>
      HttpResponse.json(await prepare(await request.json() as Record<string, unknown>), { status: prepareStatus }),
    ),
  )
  return { prepare, check, clearIssues: () => { currentIssues = [] } }
}

// The submit button turns enabled, then can flip back to disabled while a
// debounced re-check starts. Under CI load a single click right after the
// enabled assertion can land in that window and do nothing, so click again
// until the handler has run. A click on a disabled button is a no-op, so the
// handler still runs once.
async function submitCrossCluster(onCrossClusterMigrate: ReturnType<typeof vi.fn>) {
  await waitFor(() => {
    if (onCrossClusterMigrate.mock.calls.length === 0) {
      fireEvent.click(screen.getByRole('button', { name: 'Start Cross-Cluster Migration' }))
    }
    expect(onCrossClusterMigrate).toHaveBeenCalled()
  })
}

// `rowLabel` must match a check row only. A pattern that also matches the
// dialog itself returns at once and waits for nothing: /VMID/ matched the
// "VMID 100" of the source card, so the row was then looked up with the 1 s
// default and missed on a slow run. Pass the exact label for such a row.
async function renderPrereqs(rowLabel: RegExp | string = /High Availability|Replication|Snapshots|Site Recovery/) {
  useLicenseMock.mockReturnValue({ hasFeature: () => true, loading: false })
  const props = { ...makeProps(), isCluster: false, onCrossClusterMigrate: vi.fn().mockResolvedValue(undefined) }
  const view = renderWithProviders(<MigrateVmDialog {...props} />)
  await waitFor(() => expect(screen.getByRole('combobox')).toBeInTheDocument(), { timeout: 10_000 })
  fireEvent.mouseDown(screen.getByRole('combobox'))
  fireEvent.click(await screen.findByRole('option', { name: /Remote cluster/ }))
  // A check row carries its short domain label plus the actual values; the
  // route's sentence lives in the tooltip now.
  await screen.findAllByText(rowLabel, {}, { timeout: 10_000 })
  return { ...view, props }
}

async function clearReversible() {
  const button =
    screen.queryByRole('button', { name: 'Remove from HA' }) ||
    screen.getByRole('button', { name: /Remove \d+ replication job/ })
  fireEvent.click(button)
  await screen.findByText('Re-apply HA and replication on the target cluster', {}, { timeout: 10_000 })
}

/** The prepare POST carries the target once its node is known: wait for it so the body is deterministic. */
async function waitForTargetNode() {
  // The target Selects carry no accessible name: cluster, node, storage, bridge.
  await waitFor(() => expect(screen.getAllByRole('combobox')[1]).toHaveTextContent('remote1'), { timeout: 10_000 })
}

function restoreSwitch() {
  return screen.getByLabelText('Re-apply HA and replication on the target cluster')
}

describe('MigrateVmDialog - failed loads', () => {
  it('reports a nodes list it could not load and offers no disk when the VM config is refused', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    seedHandlers()
    server.use(
      http.get(`*/api/v1/connections/${CONN_ID}/nodes`, () => HttpResponse.error()),
      http.get(`*/api/v1/connections/${CONN_ID}/guests/qemu/${CURRENT_NODE}/${VMID}/config`, () =>
        HttpResponse.json({ error: 'denied' }, { status: 500 }),
      ),
      http.get(`*/api/v1/connections/${CONN_ID}/ha`, () => HttpResponse.json({ error: 'denied' }, { status: 500 })),
    )
    renderWithProviders(<MigrateVmDialog {...makeProps()} />)

    expect(await screen.findByText('Failed to load nodes list', {}, { timeout: 10_000 })).toBeInTheDocument()
    expect(logged).toHaveBeenCalledWith('Error loading nodes:', expect.anything())
    expect(screen.queryByText(/scsi0/)).not.toBeInTheDocument()
  })

  it('logs an HA status it could not load', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    seedHandlers()
    server.use(http.get(`*/api/v1/connections/${CONN_ID}/ha`, () => HttpResponse.error()))
    renderWithProviders(<MigrateVmDialog {...makeProps()} />)

    await waitFor(() => expect(logged).toHaveBeenCalledWith('Error loading HA status:', expect.anything()), { timeout: 10_000 })
    expect(screen.queryByText('HA affinity conflict')).not.toBeInTheDocument()
  })
})

describe('MigrateVmDialog - cross-cluster prerequisites', () => {
  it('clears an HA blocker through the prepare POST endpoint', async () => {
    const { prepare } = seedPrereqHandlers()
    await renderPrereqs()
    await waitForTargetNode()
    expect(screen.getByRole('button', { name: 'Remove from HA' })).toBeEnabled()
    await clearReversible()
    expect(prepare).toHaveBeenCalledExactlyOnceWith({ removeHa: true, target: { connectionId: REMOTE_CONN_ID, node: 'remote1' } })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start Cross-Cluster Migration' })).toBeEnabled())
  })

  it('gives each blocker its own action and never bundles the snapshot deletion', async () => {
    const { prepare } = seedPrereqHandlers({ issues: [haBlocker, replicationBlocker, snapshotsBlocker] })
    await renderPrereqs()
    await waitForTargetNode()

    // One row per check, one button per row, and the snapshot one is destructive
    // so it only ever opens the confirmation.
    fireEvent.click(screen.getByRole('button', { name: 'Remove 1 replication job(s)' }))
    await waitFor(() => expect(prepare).toHaveBeenCalledExactlyOnceWith({ removeReplication: true, target: { connectionId: REMOTE_CONN_ID, node: 'remote1' } }))
    expect(prepare).not.toHaveBeenCalledWith(expect.objectContaining({ removeSnapshots: expect.anything() }))
    expect(screen.getByRole('button', { name: 'Delete 2 snapshot(s)' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Start Cross-Cluster Migration' })).toBeDisabled()
  })

  it('never offers an action on a ProxCenter replication job, which may cover other guests', async () => {
    // A pvesr job is bound to ONE guest, so clearing it is safe. A Site Recovery
    // job carries a list of VMIDs: clearing it to unblock this guest would stop
    // replicating the others, so the row is advisory and button-free.
    seedPrereqHandlers({ issues: [siteRecoveryAdvisory] })
    await renderPrereqs()

    const row = (await screen.findByText('Site Recovery')).closest('div')
    expect(row).not.toBeNull()
    expect(within(row as HTMLElement).queryByRole('button')).toBeNull()
    expect(screen.getByText('Covered by replication job "DR nightly", which also covers 2 other guest(s)')).toBeInTheDocument()

    // Advisory only: it must not block the migration.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Start Cross-Cluster Migration' })).toBeEnabled())
  })

  it('never repeats a row label in its own detail, and localises the values', async () => {
    // "VMID" + "VMID 100 already exists on target cluster" said it twice and in
    // English whatever the locale. The route sends the values, the row renders
    // them under its label.
    seedPrereqHandlers({ issues: [vmidCollision] })
    await renderPrereqs('VMID')

    const row = (await screen.findByText('VMID')).closest('div') as HTMLElement
    expect(within(row).getByText('100 already used on remote1')).toBeInTheDocument()
    expect(row.textContent).not.toMatch(/VMID\s+VMID/)
  })

  it('says which storage types Proxmox cannot copy between, in the reader\'s language', async () => {
    seedPrereqHandlers({ issues: [{
      type: 'error', code: 'STORAGE_FORMAT_MISMATCH', message: 'Proxmox cannot copy a rbd disk to the zfspool storage "ZFS-Pool" offline',
      context: { storage: 'ZFS-Pool', sourceType: 'rbd', targetType: 'zfspool' },
    }] })
    await renderPrereqs('Target storage')

    const row = (await screen.findByText('Target storage')).closest('div') as HTMLElement
    expect(within(row).getByText('rbd disks cannot be copied offline to zfspool (ZFS-Pool)')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Start Cross-Cluster Migration' })).toBeDisabled()
  })

  it('fills the next free target VMID from the row that reports the collision (#1392)', async () => {
    seedPrereqHandlers({ issues: [vmidCollision] })
    const checkBodies: any[] = []
    server.use(
      http.get(`*/api/v1/connections/${REMOTE_CONN_ID}/cluster/nextid`, () => HttpResponse.json({ data: 101, available: true })),
      http.post(`${REMOTE_MIGRATE_URL}/check`, async ({ request }) => {
        const body = await request.json() as any
        checkBodies.push(body)
        return HttpResponse.json({ issues: body.targetVmid ? [] : [vmidCollision] })
      }),
    )
    const { props } = await renderPrereqs('VMID')

    fireEvent.click(await screen.findByRole('button', { name: 'Use next free ID' }, { timeout: 10_000 }))

    // The chosen ID is shown, the preflight re-runs with it and the row clears.
    await waitFor(() => expect(screen.getByLabelText('Target VM ID (optional)')).toHaveValue(101), { timeout: 10_000 })
    await waitFor(() => expect(checkBodies.at(-1)?.targetVmid).toBe(101), { timeout: 10_000 })
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Use next free ID' })).not.toBeInTheDocument(), { timeout: 10_000 })

    await submitCrossCluster(props.onCrossClusterMigrate)
    expect(props.onCrossClusterMigrate.mock.calls[0][0]).toMatchObject({ targetVmid: 101 })
  })

  it('reports a failed next-ID lookup on its own row and leaves the field empty', async () => {
    seedPrereqHandlers({ issues: [vmidCollision] })
    server.use(http.get(`*/api/v1/connections/${REMOTE_CONN_ID}/cluster/nextid`, () =>
      HttpResponse.json({ error: 'Target unreachable' }, { status: 503 })))
    await renderPrereqs('VMID')

    fireEvent.click(await screen.findByRole('button', { name: 'Use next free ID' }, { timeout: 10_000 }))

    expect(await screen.findByText('Target unreachable', {}, { timeout: 10_000 })).toBeInTheDocument()
  })

  it('offers the live choice as a switch right under the target', async () => {
    seedPrereqHandlers({ issues: [] })
    await renderPrereqs(/Prerequisites|All checks/)

    expect(within(screen.getByTestId('migrate-online-cross')).getByLabelText('Live Migration (Online)')).toBeInTheDocument()
  })

  // A slow answer for the node first selected must not land on the node
  // picked since (nor on an unmounted dialog: CI, 2026-12-10).
  it('logs remote storages it could not load and offers none', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    seedPrereqHandlers({ issues: [] })
    server.use(http.get(`*/api/v1/connections/${REMOTE_CONN_ID}/nodes/:node/storages`, () => HttpResponse.error()))
    await renderPrereqs('Target Node')
    await waitForTargetNode()

    await waitFor(() => expect(logged).toHaveBeenCalledWith('Error loading remote resources:', expect.anything()), { timeout: 10_000 })
    fireEvent.mouseDown(screen.getAllByRole('combobox')[2])
    expect(screen.queryByRole('option', { name: /storage/ })).not.toBeInTheDocument()
  })

  it('keeps the storages of the node picked last when an earlier load answers late', async () => {
    seedPrereqHandlers({ issues: [] })
    let release!: () => void
    const late = new Promise<void>(resolve => { release = resolve })
    server.use(
      http.get(`*/api/v1/connections/${REMOTE_CONN_ID}/nodes/:node/storages`, async ({ params }) => {
        if (params.node === 'remote1') await late
        return HttpResponse.json({ data: [{ storage: `${params.node}-storage`, type: 'zfspool', content: 'images' }] })
      }),
    )
    await renderPrereqs('Target Node')
    await waitForTargetNode()
    const combo = (i: number) => screen.getAllByRole('combobox')[i]
    fireEvent.mouseDown(combo(1))
    fireEvent.click(await screen.findByRole('option', { name: /remote2/ }))
    await waitFor(() => expect(combo(2)).toHaveTextContent('remote2-storage'), { timeout: 10_000 })
    await act(async () => {
      release()
      await new Promise(r => setTimeout(r, 50))
    })
    expect(combo(2)).toHaveTextContent('remote2-storage')
    fireEvent.mouseDown(combo(2))
    expect(screen.queryByRole('option', { name: /remote1-storage/ })).not.toBeInTheDocument()
  })

  it('keeps the route sentence when a check carries no values', async () => {
    // A route from an older build sends the code without its context: rendering
    // the pattern would leave holes in the line, so the sentence stays.
    const { context, ...withoutContext } = vmidCollision
    seedPrereqHandlers({ issues: [withoutContext] })
    await renderPrereqs('VMID')

    expect(await screen.findByText('VMID 100 already exists on target cluster', {}, { timeout: 10_000 })).toBeInTheDocument()
  })

  it('renders every check as one row with its short domain label', async () => {
    seedPrereqHandlers({ issues: [haBlocker, replicationBlocker, snapshotsBlocker] })
    await renderPrereqs()

    // Each check is a row carrying its short domain label, and no longer a
    // banner: the stack of Alerts made the modal taller than the viewport.
    for (const label of ['High Availability', 'Replication', 'Snapshots']) {
      expect(screen.getByText(label).closest('.MuiAlert-root')).toBeNull()
    }
  })

  it('opens a separate confirmation listing every snapshot without fetching', async () => {
    const { prepare, check } = seedPrereqHandlers({ issues: [snapshotsBlocker] })
    await renderPrereqs()
    // Source-side rows render before the target cascade (remote nodes,
    // storages, bridges, debounced check) settles. Spy only once it has, so
    // the assertion is about the click, not about background loading.
    await waitFor(() => expect(check).toHaveBeenCalledTimes(1), { timeout: 10_000 })
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    fireEvent.click(screen.getByRole('button', { name: 'Delete 2 snapshot(s)' }))
    const confirmation = screen.getByRole('dialog', { name: 'Delete snapshots permanently?' })
    for (const name of snapshotsBlocker.remediation.names) {
      expect(within(confirmation).getByText(name)).toBeInTheDocument()
    }
    expect(within(confirmation).getByText(/These snapshots of web/)).toBeInTheDocument()
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
  })

  it('deletes only the named snapshots after confirmation', async () => {
    const { prepare } = seedPrereqHandlers({ issues: [snapshotsBlocker], capture: { ha: null, replication: [], snapshotsDeleted: snapshotsBlocker.remediation.names } })
    await renderPrereqs()
    fireEvent.click(screen.getByRole('button', { name: 'Delete 2 snapshot(s)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }))
    // The target goes along, so the route clears nothing for a migration PVE would refuse.
    await waitFor(() => expect(prepare).toHaveBeenCalledExactlyOnceWith({
      removeSnapshots: snapshotsBlocker.remediation.names,
      target: { connectionId: REMOTE_CONN_ID, node: 'remote1' },
    }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Delete snapshots permanently?' })).not.toBeInTheDocument())
  })

  it('offers no removal while the target is too old for a Proxmox VE 9.3 source', async () => {
    const { prepare } = seedPrereqHandlers({ issues: [snapshotsBlocker, tunnelBlocker] })
    await renderPrereqs('Proxmox VE version')
    expect(screen.getByText(/target qemu-server 9\.2\.15, needs 9\.2\.21\+/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Delete 2 snapshot(s)' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Start Cross-Cluster Migration' })).toBeDisabled()
    expect(prepare).not.toHaveBeenCalled()
  })

  it('shows pending replication removals and continues blocking migration', async () => {
    seedPrereqHandlers({ issues: [replicationBlocker], capture: replicationCapture, pendingJobs: ['100-0'] })
    await renderPrereqs()
    await clearReversible()
    expect(await screen.findByText(/Proxmox is removing the replication job\(s\) in the background: 100-0/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Start Cross-Cluster Migration' })).toBeDisabled()
  })

  it('polls every ten seconds and stops when replication is no longer configured', async () => {
    const { check, clearIssues } = seedPrereqHandlers({ issues: [replicationBlocker], capture: replicationCapture, pendingJobs: ['100-0'] })
    await renderPrereqs()
    await waitFor(() => expect(check).toHaveBeenCalledTimes(1))
    let tick: () => Promise<void> = async () => {}
    // Capture ONLY the component's 10s poll. waitFor() below drives its own
    // setInterval, and grabbing that callback instead would leave `tick` a no-op.
    const realSetInterval = globalThis.setInterval
    const interval = vi.spyOn(globalThis, 'setInterval').mockImplementation(((callback: any, delay?: number, ...rest: any[]) => {
      if (delay === 10_000) {
        tick = callback
        return 882 as unknown as ReturnType<typeof setInterval>
      }
      return realSetInterval(callback, delay, ...rest)
    }) as typeof setInterval)
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval')
    await clearReversible()
    await waitFor(() => expect(check).toHaveBeenCalledTimes(2))
    expect(interval).toHaveBeenCalledWith(expect.any(Function), 10_000)
    clearIssues()
    await act(async () => { await tick() })
    expect(check).toHaveBeenCalledTimes(3)
    expect(screen.queryByText(/Proxmox is removing the replication/)).not.toBeInTheDocument()
    expect(clearIntervalSpy).toHaveBeenCalledWith(882)
  })

  it('caps replication polling at twelve attempts and clears the interval on unmount', async () => {
    const { check } = seedPrereqHandlers({ issues: [replicationBlocker], capture: replicationCapture, pendingJobs: ['100-0'] })
    const { unmount } = await renderPrereqs()
    await waitFor(() => expect(check).toHaveBeenCalledTimes(1))
    let tick: () => Promise<void> = async () => {}
    // Same reason as above: only the 10s poll is ours, waitFor() owns the rest.
    const realSetInterval = globalThis.setInterval
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((callback: any, delay?: number, ...rest: any[]) => {
      if (delay === 10_000) {
        tick = callback
        return 883 as unknown as ReturnType<typeof setInterval>
      }
      return realSetInterval(callback, delay, ...rest)
    }) as typeof setInterval)
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval')
    await clearReversible()
    await waitFor(() => expect(check).toHaveBeenCalledTimes(2))
    for (let attempt = 0; attempt < 11; attempt += 1) {
      await act(async () => { await tick() })
    }
    expect(clearIntervalSpy).not.toHaveBeenCalledWith(883)
    await act(async () => { await tick() })
    expect(check).toHaveBeenCalledTimes(14)
    expect(clearIntervalSpy).toHaveBeenCalledWith(883)
    expect(screen.getByRole('button', { name: 'Start Cross-Cluster Migration' })).toBeDisabled()
    clearIntervalSpy.mockClear()
    unmount()
    expect(clearIntervalSpy).toHaveBeenCalledWith(883)
  })

  it('defaults restoration on and pre-fills the captured HA state', async () => {
    seedPrereqHandlers()
    await renderPrereqs()
    await clearReversible()
    expect(restoreSwitch()).toBeChecked()
    expect(screen.getByRole('combobox', { name: 'HA state on target' })).toHaveTextContent('stopped')
  })

  it('explains why rbd storage cannot recreate replication', async () => {
    seedPrereqHandlers({ issues: [replicationBlocker], capture: replicationCapture, storageType: 'rbd' })
    await renderPrereqs()
    await clearReversible()
    expect(screen.getByText(/Target storage "target-storage" does not support Proxmox replication/)).toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Replicate to node' })).not.toBeInTheDocument()
  })

  it('explains why a single-node target cannot recreate replication', async () => {
    seedPrereqHandlers({ issues: [replicationBlocker], capture: replicationCapture, remoteNodes: ['remote1'] })
    await renderPrereqs()
    await clearReversible()
    expect(screen.getByText('The target cluster has a single node, so replication cannot be recreated.')).toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Replicate to node' })).not.toBeInTheDocument()
  })

  it('keeps source rollback enabled when target restoration is switched off', async () => {
    seedPrereqHandlers()
    const { props } = await renderPrereqs()
    await clearReversible()
    fireEvent.click(restoreSwitch())
    expect(restoreSwitch()).not.toBeChecked()
    await submitCrossCluster(props.onCrossClusterMigrate)
    await waitFor(() => expect(props.onCrossClusterMigrate).toHaveBeenCalledWith(expect.objectContaining({
      restore: { capture: haCapture, restoreHa: false, restoreReplication: false, rollbackOnFailure: true },
    })))
  })

  it('restores replication to another node with the edited schedule and rate', async () => {
    seedPrereqHandlers({ issues: [replicationBlocker], capture: replicationCapture })
    const { props } = await renderPrereqs()
    await clearReversible()
    const target = screen.getByRole('combobox', { name: 'Replicate to node' })
    expect(target).toHaveTextContent('remote2')
    expect(screen.getByText('A newly created replication job starts with a full initial sync of every disk.')).toBeInTheDocument()
    fireEvent.mouseDown(target)
    expect(screen.queryByRole('option', { name: 'remote1' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('option', { name: 'remote2' }))
    fireEvent.change(screen.getByLabelText('Replication schedule'), { target: { value: '*/30' } })
    fireEvent.change(screen.getByLabelText('Rate limit (MB/s)'), { target: { value: '25' } })
    await submitCrossCluster(props.onCrossClusterMigrate)
    await waitFor(() => expect(props.onCrossClusterMigrate).toHaveBeenCalledWith(expect.objectContaining({
      restore: expect.objectContaining({ capture: replicationCapture, restoreReplication: true, replicationTarget: 'remote2', replicationSchedule: '*/30', replicationRate: 25, rollbackOnFailure: true }),
    })))
  })

  it('retains the capture on partial failure and displays the error', async () => {
    seedPrereqHandlers({ prepareStatus: 500 })
    await renderPrereqs()
    await clearReversible()
    expect(screen.getByText('Preparation partially failed')).toBeInTheDocument()
    expect(restoreSwitch()).toBeChecked()
    expect(screen.getByRole('combobox', { name: 'HA state on target' })).toHaveTextContent('stopped')
    expect(screen.getByRole('button', { name: 'Start Cross-Cluster Migration' })).toBeDisabled()
  })

  it('keeps the HA capture across a subsequent snapshot prepare call', async () => {
    const { prepare } = seedPrereqHandlers({ issues: [haBlocker, snapshotsBlocker] })
    const { props } = await renderPrereqs()
    await clearReversible()
    await waitFor(() => expect(screen.getByRole('button', { name: 'Delete 2 snapshot(s)' })).toBeEnabled())
    server.use(http.post(`${REMOTE_MIGRATE_URL}/prepare`, () => HttpResponse.json({
      success: true,
      capture: { ha: null, replication: [], snapshotsDeleted: snapshotsBlocker.remediation.names },
      cleared: { ha: false, replicationJobs: [], snapshots: snapshotsBlocker.remediation.names },
      pending: { replicationJobs: [] },
    })))
    server.use(http.post(`${REMOTE_MIGRATE_URL}/check`, () => HttpResponse.json({ issues: [] })))
    fireEvent.click(screen.getByRole('button', { name: 'Delete 2 snapshot(s)' }))
    fireEvent.click(screen.getByRole('button', { name: 'Delete permanently' }))
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Delete snapshots permanently?' })).not.toBeInTheDocument())
    await submitCrossCluster(props.onCrossClusterMigrate)
    await waitFor(() => expect(props.onCrossClusterMigrate).toHaveBeenCalledWith(expect.objectContaining({
      restore: expect.objectContaining({ capture: { ...haCapture, snapshotsDeleted: snapshotsBlocker.remediation.names } }),
    })))
    expect(prepare).toHaveBeenCalledTimes(1)
  })
})

describe('mergeCapture', () => {
  it('keeps the first HA capture and unions replication ids and deleted snapshot names', () => {
    const first = { ...haCapture, replication: replicationCapture.replication, snapshotsDeleted: ['before-upgrade'] }
    const next = {
      ha: { sid: 'vm:100', state: 'disabled' },
      replication: [replicationCapture.replication[0], { id: '100-1', guest: 100, target: 'pve3' }],
      snapshotsDeleted: ['before-upgrade', 'release-2026'],
    }
    expect(mergeCapture(first, next)).toEqual({
      ha: haCapture.ha,
      replication: next.replication,
      snapshotsDeleted: ['before-upgrade', 'release-2026'],
    })
    expect(first.replication).toHaveLength(1)
    expect(first.snapshotsDeleted).toEqual(['before-upgrade'])
  })

  it('accepts an initial capture and keeps the first non-null HA across calls', () => {
    const initial = mergeCapture(null, replicationCapture)
    expect(initial).toEqual(replicationCapture)
    expect(mergeCapture(initial, haCapture)).toEqual({ ...haCapture, replication: replicationCapture.replication })
  })
})

describe('crossClusterMigrate restore payload', () => {
  it('passes restore through untouched while preserving the deleteSource remap', async () => {
    const post = vi.fn()
    server.use(http.post(REMOTE_MIGRATE_URL, async ({ request }) => {
      post(await request.json())
      return HttpResponse.json({ data: 'UPID:remote-task' })
    }))
    const restore = { capture: haCapture, restoreHa: false, restoreReplication: false, rollbackOnFailure: true }
    await crossClusterMigrate({ connId: CONN_ID, node: CURRENT_NODE, type: 'qemu', vmid: VMID }, {
      targetConnectionId: REMOTE_CONN_ID, targetNode: 'remote1', targetStorage: 'target-storage', targetBridge: 'vmbr0', online: true, deleteSource: true, restore,
    })
    expect(post).toHaveBeenCalledExactlyOnceWith({
      targetConnectionId: REMOTE_CONN_ID, targetNode: 'remote1', targetStorage: 'target-storage', targetBridge: 'vmbr0', online: true, delete: true, restore,
    })
  })
})

// ui#1460: a move without copy when the target cluster reaches the same storage.
describe('MigrateVmDialog - move without copy (shared storage)', () => {
  const LXC_MIGRATE_URL = `*/api/v1/connections/${CONN_ID}/guests/lxc/${CURRENT_NODE}/${VMID}/remote-migrate`
  const proven = {
    eligible: true, relevant: true, reasons: [],
    storages: [{ storage: 'CephStoragePool', ok: true, target: 'XC-ProdCeph' }], blockers: [], isos: [],
  }

  function seedShared(answer: any = proven, opts: { url?: string; issues?: () => any[] } = {}) {
    const base = opts.url ?? REMOTE_MIGRATE_URL
    seedPrereqHandlers({ issues: [] })
    const checks: any[] = []
    const shutdown = vi.fn()
    server.use(
      http.post(`${base}/shared-storage`, () => HttpResponse.json(answer)),
      http.post(`${base}/check`, async ({ request }) => {
        checks.push(await request.json())
        return HttpResponse.json({ issues: opts.issues ? opts.issues() : [] })
      }),
      http.get(`${base}/prepare`, () => HttpResponse.json({ ha: null, replication: [], snapshots: [], siteRecoveryJobs: [] })),
      http.post(`*/api/v1/connections/${CONN_ID}/guests/:type/${CURRENT_NODE}/${VMID}/shutdown`, () => {
        shutdown()
        return HttpResponse.json({ data: 'UPID:pve1:qmshutdown:100' })
      }),
    )
    return { checks, shutdown }
  }

  async function open(props: Partial<Omit<ReturnType<typeof makeProps>, 'vmType'>> & { vmType?: 'qemu' | 'lxc' } = {}) {
    useLicenseMock.mockReturnValue({ hasFeature: () => true, loading: false })
    const all = { ...makeProps(), isCluster: false, onCrossClusterMigrate: vi.fn().mockResolvedValue(undefined), ...props }
    renderWithProviders(<MigrateVmDialog {...all} />)
    await waitFor(() => expect(screen.getByRole('combobox')).toBeInTheDocument(), { timeout: 10_000 })
    fireEvent.mouseDown(screen.getByRole('combobox'))
    fireEvent.click(await screen.findByRole('option', { name: /Remote cluster/ }))
    return all
  }

  const handoverSwitch = () => within(screen.getByTestId('migrate-handover')).getByRole('checkbox')

  it('offers it with the storage it reads the disks through, and moves only the configuration', async () => {
    const { checks } = seedShared()
    const props = await open()

    expect(await screen.findByText('CephStoragePool → XC-ProdCeph', {}, { timeout: 10_000 })).toBeInTheDocument()
    fireEvent.click(handoverSwitch())

    // No storage to pick, no live mode: the guest restarts on the target.
    expect(screen.queryByText('Target Storage')).not.toBeInTheDocument()
    expect(screen.queryByTestId('migrate-online-cross')).not.toBeInTheDocument()
    expect(screen.getByTestId('migrate-handover-start')).toBeInTheDocument()
    await waitFor(() => expect(checks.at(-1)).toMatchObject({ handover: true, targetBridge: 'vmbr0' }), { timeout: 10_000 })

    await waitFor(() => {
      if (props.onCrossClusterMigrate.mock.calls.length === 0) fireEvent.click(screen.getByRole('button', { name: 'Move without copy' }))
      expect(props.onCrossClusterMigrate).toHaveBeenCalled()
    }, { timeout: 10_000 })
    expect(props.onCrossClusterMigrate.mock.calls[0][0]).toMatchObject({
      targetConnectionId: REMOTE_CONN_ID, targetNode: 'remote1', targetBridge: 'vmbr0', handover: true, start: true,
    })
  })

  it('leaves a stopped guest stopped unless asked', async () => {
    seedShared()
    const props = await open({ vmStatus: 'stopped' })

    fireEvent.click(await waitFor(() => handoverSwitch(), { timeout: 10_000 }))
    await waitFor(() => {
      if (props.onCrossClusterMigrate.mock.calls.length === 0) fireEvent.click(screen.getByRole('button', { name: 'Move without copy' }))
      expect(props.onCrossClusterMigrate).toHaveBeenCalled()
    }, { timeout: 10_000 })
    expect(props.onCrossClusterMigrate.mock.calls[0][0]).toMatchObject({ handover: true, start: false })
  })

  it('keeps the start choice made when the move was chosen, whatever the inventory says next', async () => {
    // Lab 27/11: the container shut down from its row turned "stopped" in the
    // inventory a second before the click, and the guest landed stopped.
    seedShared()
    useLicenseMock.mockReturnValue({ hasFeature: () => true, loading: false })
    const props = { ...makeProps(), isCluster: false, onCrossClusterMigrate: vi.fn().mockResolvedValue(undefined) }
    const view = renderWithProviders(<MigrateVmDialog {...props} />)
    await waitFor(() => expect(screen.getByRole('combobox')).toBeInTheDocument(), { timeout: 10_000 })
    fireEvent.mouseDown(screen.getByRole('combobox'))
    fireEvent.click(await screen.findByRole('option', { name: /Remote cluster/ }))
    fireEvent.click(await waitFor(() => handoverSwitch(), { timeout: 10_000 }))

    view.rerender(<MigrateVmDialog {...props} vmStatus="stopped" />)

    await waitFor(() => {
      if (props.onCrossClusterMigrate.mock.calls.length === 0) fireEvent.click(screen.getByRole('button', { name: 'Move without copy' }))
      expect(props.onCrossClusterMigrate).toHaveBeenCalled()
    }, { timeout: 10_000 })
    expect(props.onCrossClusterMigrate.mock.calls[0][0]).toMatchObject({ handover: true, start: true })
  })

  it('says why it is closed instead of hiding it', async () => {
    seedShared({ ...proven, eligible: false, reasons: ['SSH_TARGET'] })
    await open()

    expect(await screen.findByText('SSH must be enabled on the target connection', {}, { timeout: 10_000 })).toBeInTheDocument()
    expect(handoverSwitch()).toBeDisabled()
  })

  it('is not offered for a guest on storages no other cluster reaches', async () => {
    seedShared({ eligible: false, relevant: false, reasons: ['STORAGE_NOT_SHARED'], storages: [{ storage: 'local-zfs', ok: false, reason: 'local-type' }], blockers: [], isos: [] })
    await open()

    await screen.findAllByText('Target Storage', {}, { timeout: 10_000 })
    expect(screen.queryByTestId('migrate-handover')).not.toBeInTheDocument()
  })

  it('shuts the guest down from the row that blocks the move', async () => {
    let running = true
    const { shutdown } = seedShared(proven, {
      issues: () => (running ? [{ type: 'error', code: 'GUEST_RUNNING', message: 'must be stopped', context: { status: 'running' }, remediation: { kind: 'shutdown', reversible: true } }] : []),
    })
    shutdown.mockImplementation(() => { running = false })
    await open()

    fireEvent.click(await waitFor(() => handoverSwitch(), { timeout: 10_000 }))
    expect(await screen.findByText('must be stopped first', {}, { timeout: 10_000 })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Shut down' }))

    await waitFor(() => expect(shutdown).toHaveBeenCalledTimes(1), { timeout: 10_000 })
    await waitFor(() => expect(screen.queryByText('must be stopped first')).not.toBeInTheDocument(), { timeout: 15_000 })
    await waitFor(() => expect(screen.getByRole('button', { name: 'Move without copy' })).toBeEnabled(), { timeout: 10_000 })
  })

  it('opens a container to the move without copy, the only cross-cluster move it has', async () => {
    seedShared(proven, { url: LXC_MIGRATE_URL })
    const props = await open({ vmType: 'lxc' })

    fireEvent.click(await waitFor(() => handoverSwitch(), { timeout: 10_000 }))
    expect(screen.queryByText('LXC containers are not supported')).not.toBeInTheDocument()
    await waitFor(() => {
      if (props.onCrossClusterMigrate.mock.calls.length === 0) fireEvent.click(screen.getByRole('button', { name: 'Move without copy' }))
      expect(props.onCrossClusterMigrate).toHaveBeenCalled()
    }, { timeout: 10_000 })
  })
})

// roadmap#294: a container moves with copy too (restart migration), and the
// source can be deleted without SSH, by the migration task itself.
describe('MigrateVmDialog - container with copy and source deletion without SSH', () => {
  const LXC_URL = `*/api/v1/connections/${CONN_ID}/guests/lxc/${CURRENT_NODE}/${VMID}/remote-migrate`

  function seedContainer({ issues = [] as any[], sourceSsh = true } = {}) {
    seedPrereqHandlers({ issues: [] })
    const checks: any[] = []
    server.use(
      http.get('*/api/v1/connections', () => HttpResponse.json({ data: [
        { id: CONN_ID, type: 'pve', sshEnabled: sourceSsh, sshConfigured: sourceSsh },
        { id: REMOTE_CONN_ID, type: 'pve', name: 'Remote cluster', baseUrl: 'https://remote', hosts: ['remote1', 'remote2'] },
      ] })),
      http.get(`*/api/v1/connections/${CONN_ID}/guests/lxc/${CURRENT_NODE}/${VMID}/config`, () =>
        HttpResponse.json({ data: { rootfs: 'local-lvm:vm-100-disk-0,size=8G', net0: 'name=eth0,bridge=vmbr0' } })),
      http.post(`${LXC_URL}/shared-storage`, () => HttpResponse.json({ eligible: false, relevant: false, reasons: [], storages: [], blockers: [], isos: [] })),
      http.post(`${LXC_URL}/check`, async ({ request }) => {
        checks.push(await request.json())
        return HttpResponse.json({ issues })
      }),
    )
    return { checks }
  }

  async function open(vmStatus = 'running') {
    useLicenseMock.mockReturnValue({ hasFeature: () => true, loading: false })
    const props = { ...makeProps(), vmType: 'lxc' as const, vmStatus, isCluster: false, onCrossClusterMigrate: vi.fn().mockResolvedValue(undefined) }
    renderWithProviders(<MigrateVmDialog {...props} />)
    await waitFor(() => expect(screen.getByRole('combobox')).toBeInTheDocument(), { timeout: 10_000 })
    fireEvent.mouseDown(screen.getByRole('combobox'))
    fireEvent.click(await screen.findByRole('option', { name: /Remote cluster/ }))
    return props
  }

  it('starts the migration of a running container with a restart, no longer turned away', async () => {
    seedContainer()
    const props = await open()

    expect(screen.queryByText('LXC containers are not supported')).not.toBeInTheDocument()
    await submitCrossCluster(props.onCrossClusterMigrate)
    expect(props.onCrossClusterMigrate.mock.calls[0][0]).toMatchObject({ targetConnectionId: REMOTE_CONN_ID, online: true, deleteSource: false })
  })

  it('names a container prerequisite without offering to remove it', async () => {
    seedContainer({ issues: [haBlocker, {
      type: 'warning', code: 'CONTAINER_RESTART', message: 'The container will be stopped',
      context: { size: 10 },
    }] })
    await open()

    expect(await screen.findByText('stopped, copied (10 GiB), then started on the target', {}, { timeout: 10_000 })).toBeInTheDocument()
    expect(screen.getAllByText('High Availability').length).toBeGreaterThan(0)
    expect(screen.queryByRole('button', { name: 'Remove from HA' })).not.toBeInTheDocument()
  })

  it('lets the source be deleted without SSH, says the task deletes it, and asks the check about it', async () => {
    const { checks } = seedContainer({ sourceSsh: false })
    const props = await open()

    fireEvent.click(await screen.findByText('Advanced Options', {}, { timeout: 10_000 }))
    const deleteBox = screen.getByRole('checkbox', { name: /Delete the source after migration/ })
    expect(deleteBox).toBeEnabled()
    expect(screen.getByText(/Proxmox deletes the source itself/)).toBeInTheDocument()
    expect(screen.getByText('SSH not enabled on source connection')).toBeInTheDocument()
    expect(screen.getByText('pct unlock 100')).toBeInTheDocument()

    fireEvent.click(deleteBox)

    // A deleted source does not stay locked: the unlock reminder goes.
    await waitFor(() => expect(screen.queryByText('SSH not enabled on source connection')).not.toBeInTheDocument())
    await waitFor(() => expect(checks.at(-1)).toMatchObject({ deleteSource: true }), { timeout: 10_000 })
    await submitCrossCluster(props.onCrossClusterMigrate)
    expect(props.onCrossClusterMigrate.mock.calls[0][0]).toMatchObject({ deleteSource: true })
  })

  it('blocks the launch when the user may not delete the guest it asks to delete', async () => {
    seedContainer({ issues: [{
      type: 'error', code: 'DELETE_NOT_ALLOWED', message: 'You are not allowed to delete this guest',
      context: { permission: 'vm.delete' },
    }] })
    await open()

    expect(await screen.findByText('you lack vm.delete on this guest: untick the source deletion', {}, { timeout: 10_000 })).toBeInTheDocument()
    expect(screen.getAllByText('Source deletion').length).toBeGreaterThan(0)
    expect(screen.getByRole('button', { name: /Start Cross-Cluster Migration/i })).toBeDisabled()
  })

  it('sums up the source on one line, disks counted in the user language', async () => {
    seedContainer()
    await open()

    await waitFor(() => expect(screen.getByTestId('migrate-source-facts')).toHaveTextContent(/1 disk, 8 GiB/), { timeout: 10_000 })
    expect(screen.getByTestId('migrate-source-facts')).toHaveTextContent(`VMID ${VMID}`)
  })

  it('tells a stopped container it is copied and stays stopped', async () => {
    seedContainer()
    await open('stopped')

    expect(await screen.findByText('Container is stopped: it is copied, then stays stopped', {}, { timeout: 10_000 })).toBeInTheDocument()
  })
})
