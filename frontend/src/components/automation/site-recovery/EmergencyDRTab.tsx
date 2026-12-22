'use client'

import { useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'

import { useSelectionGuard } from '@/hooks/useSelectionGuard'

import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  IconButton,
  ListItemText,
  Menu,
  MenuItem,
  Select,
  Skeleton,
  Snackbar,
  Switch,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Tooltip,
  Typography,
} from '@mui/material'
import { useTheme } from '@mui/material/styles'

import { GuestGlyph, guestFallbackName } from '@/components/common/GuestGlyph'
import type { GuestType, ReplicationJob, RecoveryPlan, VMRestorePoints } from '@/lib/orchestrator/site-recovery.types'
import { countGuestsFailedOver, guestStateOf, type EmergencyStartStatus } from '@/lib/site-recovery/emergencyActions'

import { buildGroups, defaultOpen, isStarted, type DRGroup, type DRReadyVM } from './emergencyGroups'
import { destinationVMID, replicatedGuestType } from './guestKind'

/** The title of the first case that holds: the reason a row action reads as it does. */
const firstReason = (...cases: Array<[boolean, string]>) => cases.find(([holds]) => holds)?.[1] ?? ''

// The replication job state as one icon: the word lives in the tooltip, so a
// row carries glyphs instead of a wall of chips. An unknown value keeps a
// neutral icon and shows the raw value rather than disappearing.
const JOB_STATUS_ICONS: Record<string, { icon: string; color: string; label: string }> = {
  synced: { icon: 'ri-checkbox-circle-line', color: 'success.main', label: 'status.synced' },
  syncing: { icon: 'ri-refresh-line', color: 'info.main', label: 'status.syncing' },
  paused: { icon: 'ri-pause-circle-line', color: 'warning.main', label: 'status.paused' },
  pending: { icon: 'ri-time-line', color: 'text.disabled', label: 'status.pending' },
  error: { icon: 'ri-error-warning-line', color: 'error.main', label: 'status.error' },
  partial: { icon: 'ri-error-warning-line', color: 'warning.main', label: 'status.partial' },
  no_match: { icon: 'ri-filter-off-line', color: 'warning.main', label: 'status.noMatch' },
  suspended: { icon: 'ri-test-tube-line', color: 'warning.main', label: 'status.suspended' },
  // Not a job state: this guest alone is out of its job's runs while its
  // replica is up on the DR site. Showing the job's own "synced" on that line
  // would tell the operator the opposite of what happens to that guest.
  replica_started: { icon: 'ri-skip-forward-line', color: 'warning.main', label: 'status.replicaStarted' },
  failed_over: { icon: 'ri-alarm-warning-line', color: 'error.main', label: 'status.failedOver' },
  // Per-guest DR states (ui#943): the guest's own state wins over its job's.
  failing_over: { icon: 'ri-loader-4-line', color: 'error.main', label: 'status.failingOver' },
  failing_back: { icon: 'ri-arrow-go-back-line', color: 'info.main', label: 'status.failingBack' },
}

export type { DRReadyVM } from './emergencyGroups'

interface EmergencyDRTabProps {
  jobs: ReplicationJob[]
  plans: RecoveryPlan[]
  loading: boolean
  connections: Array<{ id: string; name: string }>
  vmNamesByConn: Record<string, Record<number, string>>
  /** connection id -> vmid -> PVE power state, for the DR replicas listed here. */
  vmStatesByConn: Record<string, Record<number, string>>
  /** connection id -> vmid -> guest kind, so a replicated container reads as one. */
  vmTypesByConn?: Record<string, Record<number, GuestType>>
  /** Resolves "starting" when the replica keeps booting in the background. */
  onStartVM: (vmId: number, targetCluster: string, jobId: string, restorePoint?: string) => Promise<EmergencyStartStatus | void>
  onStopVM: (vmId: number, targetCluster: string, jobId: string, resumeReplication: boolean) => Promise<void>
  /** Restore points of one replicated guest, loaded when its start dialog opens. */
  loadRestorePoints: (jobId: string, vmId: number) => Promise<VMRestorePoints>
  onExecuteFailover: (planId: string) => void
  onExecuteFailback: (planId: string) => void
  onDeletePlan?: (planId: string) => void
  /** Production failover of ONE guest of its plan (ui#943), distinct from starting its replica. */
  onGuestFailover?: (vm: DRReadyVM) => void
  /** Failback of ONE failed-over guest, or the follow-up of one already failing back. */
  onGuestFailback?: (vm: DRReadyVM) => void
}

export default function EmergencyDRTab({
  jobs, plans, loading, connections, vmNamesByConn, vmStatesByConn, vmTypesByConn, onStartVM, onStopVM, loadRestorePoints,
  onExecuteFailover, onExecuteFailback, onDeletePlan, onGuestFailover, onGuestFailback
}: Readonly<EmergencyDRTabProps>) {
  const t = useTranslations('siteRecovery')
  const theme = useTheme()
  const tc = useTranslations('common')
  const [loadingVMs, setLoadingVMs] = useState<Record<string, 'starting' | 'stopping'>>({})
  const [deletePlanId, setDeletePlanId] = useState<string | null>(null)
  // Stop confirmation: the replica may be serving production right now, and
  // resuming replication rolls its image back to the last mirror snapshot,
  // so the operator confirms both the stop and the resume explicitly.
  const [stopTarget, setStopTarget] = useState<DRReadyVM | null>(null)
  const [resumeReplication, setResumeReplication] = useState(true)
  // Start confirmation: the operator picks the restore point to boot from and
  // reads what starting a single replica costs the rest of its job.
  const [startTarget, setStartTarget] = useState<DRReadyVM | null>(null)
  const [restorePoint, setRestorePoint] = useState('')
  const [restorePoints, setRestorePoints] = useState<{ loading: boolean; data: VMRestorePoints | null; failed: boolean }>({
    loading: false, data: null, failed: false
  })
  // The restore points belong to the replica whose dialog is open: an answer
  // for a dialog closed or replaced meanwhile is dropped.
  const restorePointsKey = (vm: DRReadyVM | null) => (vm ? `${vm.jobId}:${vm.vmId}` : null)
  const restorePointsGuard = useSelectionGuard(restorePointsKey(startTarget))
  // null until the operator folds or opens a group: until then the table
  // opens what needs attention, as the data refreshes underneath.
  const [openGroups, setOpenGroups] = useState<Set<string> | null>(null)
  // The clock the sync ages and the late flag read: ticking keeps them true
  // while the page stays open, instead of freezing at the last data refresh.
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 30_000)

    return () => clearInterval(tick)
  }, [])
  // The menu keeps the plan id only: the plan itself is read live, so its
  // actions follow the status as the list refreshes, and the menu closes
  // when the plan is gone.
  const [planMenu, setPlanMenu] = useState<{ anchor: HTMLElement; planId: string } | null>(null)
  const [snackbar, setSnackbar] = useState<{ open: boolean; message: string; severity: 'success' | 'info' | 'error' }>({
    open: false, message: '', severity: 'success'
  })

  const connMap = useMemo(() => {
    const m: Record<string, string> = {}
    for (const c of connections) m[c.id] = c.name
    return m
  }, [connections])

  // Build DR-ready VM list
  const { planVMs, standaloneVMs, planGroups } = useMemo(() => {
    const allDRVMs: DRReadyVM[] = []

    for (const job of jobs) {
      for (const vmId of (job.vm_ids || [])) {
        const targetVmId = destinationVMID(job.vmid_prefix, vmId)
        // The source may be the site that is down: the replica knows too.
        const guestType = replicatedGuestType(vmTypesByConn, job, vmId)

        allDRVMs.push({
          vmId,
          vmName: vmNamesByConn[job.source_cluster]?.[vmId] || guestFallbackName(guestType, vmId),
          guestType,
          targetVmId,
          sourceCluster: job.source_cluster,
          targetCluster: job.target_cluster,
          jobId: job.id,
          jobStatus: (job.suspended_vmids || []).includes(vmId) ? 'replica_started' : job.status,
          lastSync: job.last_sync || null,
          rpoTarget: job.rpo_target,
        })
      }
    }

    // Attach plan info
    const vmInPlan = new Set<number>()
    for (const plan of plans) {
      for (const pvm of (plan.vms || [])) {
        vmInPlan.add(pvm.vm_id)
        const drvm = allDRVMs.find(v => v.vmId === pvm.vm_id && v.sourceCluster === plan.source_cluster)
        if (drvm) {
          drvm.planId = plan.id
          drvm.planName = plan.name
          drvm.planStatus = plan.status
          drvm.planActiveTest = !!plan.active_test_execution_id
          drvm.tier = pvm.tier
          drvm.bootOrder = pvm.boot_order
          drvm.siblingCount = Math.max(0, (plan.vms || []).length - 1)
          // The guest's own DR state replaces its job's status on the row:
          // a job reading "synced" says nothing about a guest whose replica
          // is production on the DR site.
          const guest = guestStateOf(plan, pvm.vm_id)
          drvm.guestState = guest?.state || null
          if (guest) drvm.jobStatus = guest.state
        }
      }
    }

    const pVMs = allDRVMs.filter(v => v.planId)
    const sVMs = allDRVMs.filter(v => !v.planId)

    // Group by plan
    const groups: Record<string, { plan: RecoveryPlan; vms: DRReadyVM[] }> = {}
    for (const vm of pVMs) {
      if (!vm.planId) continue
      if (!groups[vm.planId]) {
        const plan = plans.find(p => p.id === vm.planId)!
        groups[vm.planId] = { plan, vms: [] }
      }
      groups[vm.planId].vms.push(vm)
    }

    // Sort VMs within each plan by tier then boot order
    for (const g of Object.values(groups)) {
      g.vms.sort((a, b) => (a.tier || 99) - (b.tier || 99) || (a.bootOrder || 99) - (b.bootOrder || 99))
    }

    return { planVMs: pVMs, standaloneVMs: sVMs, planGroups: groups }
  }, [jobs, plans, vmNamesByConn, vmTypesByConn])

  const groups = useMemo(
    () => buildGroups(planGroups, standaloneVMs, vm => vmStatesByConn[vm.targetCluster]?.[vm.targetVmId], now),
    [planGroups, standaloneVMs, vmStatesByConn, now],
  )

  const totalDR = planVMs.length + standaloneVMs.length
  const healthyJobs = jobs.filter(j => j.status === 'synced' || j.status === 'syncing').length
  const totalJobs = jobs.length

  const handleStartVM = async (vm: DRReadyVM, snapshot: string) => {
    const key = `${vm.vmId}`
    setLoadingVMs(prev => ({ ...prev, [key]: 'starting' }))
    try {
      const status = await onStartVM(vm.vmId, vm.targetCluster, vm.jobId, snapshot || undefined)

      setSnackbar(status === 'starting'
        ? { open: true, message: t('emergencyDR.startingInBackground'), severity: 'info' }
        : { open: true, message: t('emergencyDR.vmStarted', { name: vm.vmName, vmid: vm.targetVmId }), severity: 'success' })
    } catch (e: any) {
      setSnackbar({ open: true, message: e?.message || 'Failed to start VM', severity: 'error' })
    } finally {
      setLoadingVMs(prev => { const n = { ...prev }; delete n[key]; return n })
    }
  }

  const handleStopVM = async (vm: DRReadyVM, resume: boolean) => {
    const key = `${vm.vmId}`
    setLoadingVMs(prev => ({ ...prev, [key]: 'stopping' }))
    try {
      await onStopVM(vm.vmId, vm.targetCluster, vm.jobId, resume)
      setSnackbar({ open: true, message: t('emergencyDR.vmStopped', { name: vm.vmName, vmid: vm.targetVmId }), severity: 'success' })
    } catch (e: any) {
      setSnackbar({ open: true, message: e?.message || 'Failed to stop VM', severity: 'error' })
    } finally {
      setLoadingVMs(prev => { const n = { ...prev }; delete n[key]; return n })
    }
  }

  // The orchestrator refuses to start a replica while its job is mid-transfer
  // (the rollback and the boot would race the import-diff writing those same
  // disks). Read it live rather than from the row captured when the dialog
  // opened: the jobs list refreshes underneath, so the operator sees the
  // button unlock on its own when the sync ends.
  const startJobSyncing = !!startTarget && jobs.find(j => j.id === startTarget.jobId)?.status === 'syncing'

  // Only a job the start emptied entirely is paused, so only there does the
  // stop have a job to resume. Everywhere else the guest simply rejoins the
  // next run, and a switch would suggest a choice that does not exist.
  const stopJobPaused = !!stopTarget && jobs.find(j => j.id === stopTarget.jobId)?.status === 'paused'

  const openStartDialog = (vm: DRReadyVM) => {
    const req = restorePointsGuard.switchTo(restorePointsKey(vm))

    setRestorePoint('')
    setStartTarget(vm)
    setRestorePoints({ loading: true, data: null, failed: false })
    loadRestorePoints(vm.jobId, vm.vmId)
      .then(data => { if (req.isCurrent()) setRestorePoints({ loading: false, data, failed: false }) })
      .catch(() => { if (req.isCurrent()) setRestorePoints({ loading: false, data: null, failed: true }) })
  }

  const openStopDialog = (vm: DRReadyVM) => {
    setResumeReplication(true)
    setStopTarget(vm)
  }

  // The DR replica's own power state, read from the cluster inventory the page
  // already loads. PVE reports a PAUSED guest as "running" too, which is why
  // the chip says started/stopped rather than running/paused.
  const replicaState = (vm: DRReadyVM) => vmStatesByConn[vm.targetCluster]?.[vm.targetVmId]

  // How many OTHER guests stop replicating while this one runs on the DR site:
  // the emergency start pauses the job, and a job can protect many guests.
  const jobSiblingCount = (vm: DRReadyVM) => {
    const job = jobs.find(j => j.id === vm.jobId)

    return Math.max(0, (job?.vm_ids?.length || 1) - 1)
  }

  const tierLabel = (tier?: number) => {
    switch (tier) {
      case 1: return t('plans.tierCritical')
      case 2: return t('plans.tierImportant')
      case 3: return t('plans.tierStandard')
      default: return '-'
    }
  }

  // The plan status is a raw enum ("failed_over", "failing_back"): the same
  // translated labels RecoveryPlansTab uses, so the panic screen never shows
  // a key with an underscore in it. An unknown value falls back to itself.
  // A partially failed over plan counts its guests (ui#943).
  const planStatusLabel = (plan: RecoveryPlan) => {
    const status = plan.status as string

    if (status === 'failing_back') return t('plans.statusFailingBack')
    if (status === 'partially_failed_over') {
      return t('emergencyDR.planGuestsOver', { over: countGuestsFailedOver(plan), total: (plan.vms || []).length })
    }

    const key = `planStatus.${status}`
    const label = t.has(key) ? t(key) : status

    return label
  }

  const planStatusColor = (status: string): 'success' | 'error' | 'info' | 'warning' => {
    if (status === 'ready') return 'success'
    if (status === 'failed_over') return 'error'
    if (status === 'executing' || status === 'failing_back') return 'info'

    return 'warning'
  }

  // Which per-guest action the row offers (ui#943). The plan's own
  // execution, a test on the DR site or the plan failed over as a whole
  // lock the failover; the guest's own state decides between the rest.
  const planBusy = (vm: DRReadyVM) =>
    vm.planStatus === 'executing' || vm.planStatus === 'failing_back' || vm.planStatus === 'failed_over' || !!vm.planActiveTest

  // started / stopped / unknown, never the raw PVE word: "running" there also
  // covers a paused guest, and an operator reading "running" on a DR row in
  // the middle of an incident must not be told the replica is serving.
  const replicaChip = (state?: string) => {
    if (!state) return <Typography variant="body2" sx={{ color: 'text.disabled' }}>-</Typography>

    const started = state === 'running' || state === 'paused'

    return (
      <Tooltip title={started ? t('emergencyDR.replicaStartedHint') : ''} disableHoverListener={!started} arrow>
        <Chip
          size="small"
          variant="outlined"
          color={started ? 'success' : 'default'}
          icon={<i className={started ? 'ri-play-circle-line' : 'ri-stop-circle-line'} style={{ fontSize: 14 }} />}
          label={started ? t('emergencyDR.replicaStarted') : t('emergencyDR.replicaStopped')}
        />
      </Tooltip>
    )
  }

  const statusIcon = (status: string) => {
    const spec = JOB_STATUS_ICONS[status]

    return (
      <Tooltip title={spec ? t(spec.label) : status} arrow>
        <Box
          component="i"
          className={spec?.icon || 'ri-question-line'}
          sx={{ fontSize: 18, color: spec?.color || 'text.disabled', display: 'inline-flex' }}
        />
      </Tooltip>
    )
  }

  const formatLastSync = (ls: string | null) => {
    if (!ls) return '-'
    const d = new Date(ls)
    const ago = Math.floor((now - d.getTime()) / 1000)
    if (ago < 60) return `${ago}s ago`
    if (ago < 3600) return `${Math.floor(ago / 60)}m ago`
    if (ago < 86400) return `${Math.floor(ago / 3600)}h ago`
    return `${Math.floor(ago / 86400)}d ago`
  }

  if (loading) {
    return (
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        <Skeleton variant="rounded" height={60} />
        <Skeleton variant="rounded" height={300} />
      </Box>
    )
  }

  if (totalDR === 0) {
    return (
      <Card variant="outlined">
        <CardContent sx={{ textAlign: 'center', py: 6 }}>
          <i className="ri-alarm-warning-line" style={{ fontSize: 48, opacity: 0.3 }} />
          <Typography variant="h6" sx={{ mt: 2, opacity: 0.7 }}>{t('emergencyDR.noVMs')}</Typography>
          <Typography variant="body2" sx={{ color: 'text.secondary', mt: 0.5 }}>
            {t('emergencyDR.noVMsDesc')}
          </Typography>
        </CardContent>
      </Card>
    )
  }

  const formatRpo = (seconds: number) =>
    seconds >= 3600 ? `${Math.floor(seconds / 3600)}h` : `${Math.floor(seconds / 60)}m`

  // A plan whose guests (some or all) run on the DR site offers its failback
  // first; any other plan offers its failover. The other action stays in the
  // plan menu with the rules it always had.
  const isFailbackStatus = (status: string) =>
    status === 'failed_over' || status === 'failing_back' || status === 'partially_failed_over'
  const failoverLocked = (status: string) =>
    status === 'executing' || status === 'failed_over' || status === 'failing_back'

  const effectiveOpen = openGroups ?? defaultOpen(groups)
  const toggleGroup = (key: string) => {
    setOpenGroups(prev => {
      const next = new Set(prev ?? defaultOpen(groups))

      if (next.has(key)) next.delete(key)
      else next.add(key)

      return next
    })
  }

  // The row icons stay quiet: their color shows on hover only, so the page
  // keeps red for what is actually wrong.
  const quietAction = (color: string) => ({
    color: 'text.secondary',
    '&:hover': { bgcolor: `${color}.main`, color: 'white' },
  })

  const renderGuestRow = (vm: DRReadyVM) => {
    const key = `${vm.vmId}`
    const vmLoading = loadingVMs[key]
    // Each action follows the replica it acts on: starting a replica
    // that already runs does nothing but pause its job again, and
    // stopping one that is already down is just as empty. An unknown
    // state (the inventory has no row for that replica) leaves both
    // enabled rather than locking the operator out during an incident.
    const state = replicaState(vm)
    const replicaStarted = isStarted(state)
    const replicaStopped = state === 'stopped'
    // A failed over guest's replica IS production: starting it again
    // would roll it back, stopping it would hand it to the next sync.
    // Both actions step aside for the failback (ui#943).
    const guestLocked = !!vm.guestState
    const startTitle = firstReason(
      [guestLocked, t('emergencyDR.guestActionsLocked')],
      [replicaStarted, t('emergencyDR.startVMAlreadyStarted')],
      [true, t('emergencyDR.startReplica')],
    )
    const stopTitle = firstReason(
      [guestLocked, t('emergencyDR.guestActionsLocked')],
      [replicaStopped, t('emergencyDR.stopVMAlreadyStopped')],
      [true, t('emergencyDR.stopReplica')],
    )
    const failoverTitle = firstReason(
      [vm.guestState === 'failing_over', t('emergencyDR.guestFailingOver')],
      [!!vm.guestState, t('emergencyDR.guestActionsLocked')],
      [planBusy(vm), t('emergencyDR.planBusyForGuest')],
      [true, t('emergencyDR.failoverVM')],
    )
    const failbackTitle = vm.guestState === 'failing_back' ? t('emergencyDR.openGuestFailback') : t('emergencyDR.failbackVM')

    return (
      <TableRow key={`${vm.jobId}:${vm.vmId}`} hover data-row-kind="guest">
        <TableCell>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, pl: 4.5 }}>
            {/* The source guest, with its power dot like every guest row of the product. */}
            <GuestGlyph type={vm.guestType} status={vmStatesByConn[vm.sourceCluster]?.[vm.vmId]} dotBorder={theme.palette.background.paper} />
            <Typography variant="body2" sx={{ fontWeight: 500 }}>{vm.vmName}</Typography>
            {vm.tier ? <Chip size="small" label={tierLabel(vm.tier)} variant="outlined" /> : null}
          </Box>
        </TableCell>
        <TableCell>
          <Typography variant="body2" sx={{ color: 'text.secondary', whiteSpace: 'nowrap' }}>
            <code>{vm.vmId}</code> → <code>{vm.targetVmId}</code>
          </Typography>
        </TableCell>
        <TableCell>{statusIcon(vm.jobStatus)}</TableCell>
        <TableCell>{replicaChip(state)}</TableCell>
        <TableCell>
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>{formatLastSync(vm.lastSync)}</Typography>
        </TableCell>
        <TableCell>
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>{formatRpo(vm.rpoTarget)}</Typography>
        </TableCell>
        <TableCell align="right">
          <Box sx={{ display: 'flex', gap: 0.5, justifyContent: 'flex-end' }}>
            <Tooltip title={startTitle}>
              <span>
                <IconButton
                  size="small"
                  disabled={!!vmLoading || replicaStarted || guestLocked}
                  onClick={() => openStartDialog(vm)}
                  sx={quietAction('success')}
                >
                  {vmLoading === 'starting' ? <CircularProgress size={16} /> : <i className="ri-play-circle-line" style={{ fontSize: 18 }} />}
                </IconButton>
              </span>
            </Tooltip>
            <Tooltip title={stopTitle}>
              <span>
                <IconButton
                  size="small"
                  disabled={!!vmLoading || replicaStopped || guestLocked}
                  onClick={() => openStopDialog(vm)}
                  sx={quietAction('warning')}
                >
                  {vmLoading === 'stopping' ? <CircularProgress size={16} /> : <i className="ri-stop-circle-line" style={{ fontSize: 18 }} />}
                </IconButton>
              </span>
            </Tooltip>
            {/* Production failover and failback of this ONE guest (ui#943):
                the plan keeps replicating its other guests. Only a guest
                of a plan carries them, a standalone replica has no plan
                to hold its state. */}
            {vm.planId && onGuestFailover && (
              vm.guestState === 'failed_over' || vm.guestState === 'failing_back' ? (
                <Tooltip title={failbackTitle}>
                  <span>
                    <IconButton
                      size="small"
                      data-testid={`guest-failback-${vm.vmId}`}
                      disabled={!!vmLoading || !onGuestFailback}
                      onClick={() => onGuestFailback?.(vm)}
                      sx={quietAction('info')}
                    >
                      <i className="ri-arrow-go-back-line" style={{ fontSize: 18 }} />
                    </IconButton>
                  </span>
                </Tooltip>
              ) : (
                <Tooltip title={failoverTitle}>
                  <span>
                    <IconButton
                      size="small"
                      data-testid={`guest-failover-${vm.vmId}`}
                      disabled={!!vmLoading || guestLocked || planBusy(vm)}
                      onClick={() => onGuestFailover(vm)}
                      sx={quietAction('error')}
                    >
                      {vm.guestState === 'failing_over' ? <CircularProgress size={16} color="error" /> : <i className="ri-shield-star-line" style={{ fontSize: 18 }} />}
                    </IconButton>
                  </span>
                </Tooltip>
              )
            )}
          </Box>
        </TableCell>
      </TableRow>
    )
  }

  const renderPlanActions = (plan: RecoveryPlan) => {
    const status = plan.status as string
    const failback = isFailbackStatus(status)

    return (
      <Box sx={{ display: 'flex', gap: 0.5, justifyContent: 'flex-end', alignItems: 'center' }}>
        {failback ? (
          <Tooltip title={status === 'partially_failed_over' ? t('emergencyDR.planFailbackPartial') : ''} disableHoverListener={status !== 'partially_failed_over'} arrow>
            {/* The span carries the tooltip text, so the button keeps its own name. */}
            <span>
              <Button
                variant="outlined"
                color="inherit"
                size="small"
                startIcon={<i className="ri-arrow-go-back-line" />}
                onClick={() => onExecuteFailback(plan.id)}
                sx={{ whiteSpace: 'nowrap' }}
              >
                {status === 'failing_back' ? t('emergencyDR.openPlanFailback') : t('emergencyDR.planFailback')}
              </Button>
            </span>
          </Tooltip>
        ) : (
          <Button
            variant="outlined"
            color="inherit"
            size="small"
            startIcon={<i className="ri-alarm-warning-line" />}
            onClick={() => onExecuteFailover(plan.id)}
            disabled={failoverLocked(status)}
            sx={{ whiteSpace: 'nowrap' }}
          >
            {t('emergencyDR.emergencyFailover')}
          </Button>
        )}
        <IconButton
          size="small"
          aria-label={t('emergencyDR.planActions')}
          aria-haspopup="menu"
          aria-expanded={planMenu?.planId === plan.id}
          data-testid={`plan-menu-${plan.id}`}
          onClick={e => setPlanMenu({ anchor: e.currentTarget, planId: plan.id })}
          sx={{ color: 'text.secondary' }}
        >
          <i className="ri-more-2-fill" style={{ fontSize: 18 }} />
        </IconButton>
      </Box>
    )
  }

  const renderGroup = (group: DRGroup) => {
    const open = effectiveOpen.has(group.key)
    const { plan } = group

    return [
      <TableRow key={`group:${group.key}`} data-row-kind="plan" sx={{ bgcolor: 'action.hover' }}>
        <TableCell>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <IconButton
              size="small"
              aria-label={open ? t('emergencyDR.collapsePlan') : t('emergencyDR.expandPlan')}
              aria-expanded={open}
              onClick={() => toggleGroup(group.key)}
            >
              <i className={open ? 'ri-arrow-down-s-line' : 'ri-arrow-right-s-line'} style={{ fontSize: 18 }} />
            </IconButton>
            <i className={plan ? 'ri-file-shield-2-line' : 'ri-server-line'} style={{ fontSize: 18 }} />
            <Typography variant="body2" sx={{ fontWeight: 600 }}>{plan ? plan.name : t('emergencyDR.standaloneTitle')}</Typography>
            {plan && (
              <Typography variant="body2" sx={{ color: 'text.secondary', whiteSpace: 'nowrap' }}>
                {connMap[plan.source_cluster] || plan.source_cluster} → {connMap[plan.target_cluster] || plan.target_cluster}
              </Typography>
            )}
          </Box>
        </TableCell>
        <TableCell>
          <Typography variant="body2" sx={{ whiteSpace: 'nowrap' }}>{t('emergencyDR.guestCount', { count: group.vms.length })}</Typography>
        </TableCell>
        <TableCell>
          {plan && <Chip size="small" label={planStatusLabel(plan)} color={planStatusColor(plan.status)} />}
        </TableCell>
        <TableCell>
          <Typography variant="body2" sx={{ color: 'text.secondary', whiteSpace: 'nowrap' }}>
            {t('emergencyDR.replicasStarted', { started: group.replicasStarted, total: group.vms.length })}
          </Typography>
        </TableCell>
        <TableCell>
          <Tooltip title={plan ? t('emergencyDR.oldestSyncHint') : t('emergencyDR.oldestSyncHintStandalone')} arrow>
            <Typography variant="body2" sx={{ color: 'text.secondary' }} component="span">{formatLastSync(group.oldestSync)}</Typography>
          </Tooltip>
        </TableCell>
        <TableCell>
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>{formatRpo(group.shortestRpo)}</Typography>
        </TableCell>
        <TableCell align="right">{plan && renderPlanActions(plan)}</TableCell>
      </TableRow>,
      ...(open ? group.vms.map(renderGuestRow) : []),
    ]
  }

  const menuPlan = planMenu ? plans.find(p => p.id === planMenu.planId) ?? null : null
  const menuStatus = (menuPlan?.status ?? '') as string

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2.5 }}>
      {/* Summary bar */}
      <Card variant="outlined">
        <CardContent sx={{ display: 'flex', alignItems: 'center', gap: 3, py: '12px !important' }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className="ri-alarm-warning-line" style={{ fontSize: 20, color: 'var(--mui-palette-warning-main)' }} />
            <Typography variant="subtitle2">{t('emergencyDR.title')}</Typography>
          </Box>
          <Chip label={`${totalDR} ${t('emergencyDR.drReadyVMs')}`} size="small" color="warning" variant="outlined" />
          <Chip label={`${planVMs.length} ${t('emergencyDR.inPlans')}`} size="small" variant="outlined" />
          <Chip label={`${standaloneVMs.length} ${t('emergencyDR.standalone')}`} size="small" variant="outlined" />
          <Box sx={{ ml: 'auto' }}>
            <Chip
              label={`${t('emergencyDR.replicationHealth')}: ${healthyJobs}/${totalJobs}`}
              size="small"
              color={healthyJobs === totalJobs ? 'success' : healthyJobs > 0 ? 'warning' : 'error'}
            />
          </Box>
        </CardContent>
      </Card>

      {/* One table: a summary line per plan, the standalone guests last,
          each opened on demand; what needs the operator comes first, open. */}
      <Card variant="outlined">
        <TableContainer>
          <Table size="small">
            <TableHead>
              <TableRow>
                <TableCell>{t('emergencyDR.colGuest')}</TableCell>
                <TableCell>{t('emergencyDR.colVmid')}</TableCell>
                <TableCell>{t('emergencyDR.replStatus')}</TableCell>
                <TableCell>{t('emergencyDR.replicaState')}</TableCell>
                <TableCell>{t('emergencyDR.lastSync')}</TableCell>
                <TableCell>{t('emergencyDR.rpo')}</TableCell>
                <TableCell align="right">{t('emergencyDR.actions')}</TableCell>
              </TableRow>
            </TableHead>
            <TableBody>
              {groups.flatMap(renderGroup)}
            </TableBody>
          </Table>
        </TableContainer>
      </Card>

      <Menu anchorEl={menuPlan ? planMenu?.anchor : null} open={!!menuPlan} onClose={() => setPlanMenu(null)}>
        {menuPlan && (isFailbackStatus(menuStatus) ? (
          <MenuItem
            disabled={failoverLocked(menuStatus)}
            onClick={() => { const id = menuPlan.id; setPlanMenu(null); onExecuteFailover(id) }}
          >
            <ListItemText primary={t('emergencyDR.emergencyFailover')} />
          </MenuItem>
        ) : (
          <MenuItem disabled>
            <ListItemText primary={t('emergencyDR.planFailback')} secondary={t('emergencyDR.planFailbackDisabled')} />
          </MenuItem>
        ))}
        {menuPlan && onDeletePlan && (
          <MenuItem
            onClick={() => { const id = menuPlan.id; setPlanMenu(null); setDeletePlanId(id) }}
            sx={{ color: 'error.main' }}
          >
            <ListItemText primary={t('plans.deletePlan')} />
          </MenuItem>
        )}
      </Menu>

      <Snackbar
        open={snackbar.open}
        autoHideDuration={5000}
        onClose={() => setSnackbar(prev => ({ ...prev, open: false }))}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
      >
        <Alert
          onClose={() => setSnackbar(prev => ({ ...prev, open: false }))}
          severity={snackbar.severity}
          variant="filled"
          sx={{ width: '100%' }}
        >
          {snackbar.message}
        </Alert>
      </Snackbar>

      {/* Start DR VM Dialog: restore point choice and what the start costs */}
      <Dialog open={!!startTarget} onClose={() => setStartTarget(null)} maxWidth="sm" fullWidth>
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <i className="ri-play-circle-line" style={{ fontSize: 20 }} />
          {t('emergencyDR.startVMTitle', { name: startTarget?.vmName || '' })}
        </DialogTitle>
        <DialogContent>
          <Typography variant="body2">
            {t('emergencyDR.startVMBody', { vmid: startTarget?.targetVmId || 0 })}
          </Typography>

          <Box sx={{ mt: 2, display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
            <Typography variant="body2" sx={{ fontWeight: 500 }}>{t('failover.restorePoint')}</Typography>
            {restorePoints.loading ? <CircularProgress size={18} /> : (
              (restorePoints.data?.restore_points?.length || 0) === 0 ? (
                <Typography variant="body2" sx={{ color: 'text.secondary' }}>
                  {restorePoints.failed || restorePoints.data?.error
                    ? t('failover.restorePointsLoadFailed')
                    : t('failover.restorePointsNone')}
                </Typography>
              ) : (
                <Select
                  size="small"
                  displayEmpty
                  value={restorePoint}
                  onChange={e => setRestorePoint(e.target.value)}
                  sx={{ minWidth: 240, fontSize: '0.8rem' }}
                >
                  <MenuItem value="">{t('failover.restorePointLatest')}</MenuItem>
                  {(restorePoints.data?.restore_points || []).map(rp => (
                    <MenuItem key={rp.snapshot} value={rp.snapshot}>
                      <i className="ri-camera-line" style={{ fontSize: 13, marginRight: 6, opacity: 0.7 }} />
                      {rp.created_iso ? new Date(rp.created_iso).toLocaleString() : rp.snapshot}
                    </MenuItem>
                  ))}
                </Select>
              )
            )}
          </Box>

          {startJobSyncing && (
            <Alert severity="warning" sx={{ mt: 2 }}>
              {t('emergencyDR.startVMJobSyncing')}
            </Alert>
          )}
          <Alert severity="info" sx={{ mt: 2 }}>
            {t('emergencyDR.startPausesJob', { count: startTarget ? jobSiblingCount(startTarget) : 0 })}
          </Alert>
          {!!restorePoint && (
            <Alert severity="info" sx={{ mt: 1 }}>
              {t('emergencyDR.restorePointKeepsNewer')}
            </Alert>
          )}
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setStartTarget(null)}>{tc('cancel')}</Button>
          <Button
            variant="contained"
            color="success"
            disabled={startJobSyncing}
            onClick={() => {
              const vm = startTarget
              const snapshot = restorePoint

              setStartTarget(null)
              if (vm) void handleStartVM(vm, snapshot)
            }}
          >
            {t('emergencyDR.startVM')}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Stop DR VM Confirmation Dialog */}
      <Dialog open={!!stopTarget} onClose={() => setStopTarget(null)} maxWidth="xs" fullWidth>
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <i className="ri-stop-circle-line" style={{ fontSize: 20 }} />
          {t('emergencyDR.stopVMTitle', { name: stopTarget?.vmName || '' })}
        </DialogTitle>
        <DialogContent>
          <Typography variant="body2">
            {t('emergencyDR.stopVMBody', { vmid: stopTarget?.targetVmId || 0 })}
          </Typography>
          {stopJobPaused ? (
            <>
              <FormControlLabel
                sx={{ mt: 1.5 }}
                control={<Switch checked={resumeReplication} onChange={e => setResumeReplication(e.target.checked)} />}
                label={t('emergencyDR.resumeReplication')}
              />
            </>
          ) : (
            <Typography variant="body2" sx={{ color: 'text.secondary', mt: 1.5 }}>
              {t('emergencyDR.stopVMGuestRejoins')}
            </Typography>
          )}
          <Alert severity="warning" sx={{ mt: 1 }}>
            {t('emergencyDR.resumeReplicationWarning')}
          </Alert>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setStopTarget(null)}>{tc('cancel')}</Button>
          <Button
            variant="contained"
            color="warning"
            onClick={() => {
              const vm = stopTarget
              const resume = resumeReplication

              setStopTarget(null)
              if (vm) void handleStopVM(vm, resume)
            }}
          >
            {t('emergencyDR.stopVM')}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Delete Plan Confirmation Dialog */}
      <Dialog open={!!deletePlanId} onClose={() => setDeletePlanId(null)} maxWidth="xs" fullWidth>
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1, color: 'error.main' }}>
          <i className="ri-error-warning-line" style={{ fontSize: 20 }} />
          {t('plans.deletePlan')}
        </DialogTitle>
        <DialogContent>
          <Typography variant="body2">
            {t('plans.deletePlanConfirm')}
          </Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setDeletePlanId(null)}>{tc('cancel')}</Button>
          <Button
            variant="contained"
            color="error"
            onClick={() => {
              if (deletePlanId && onDeletePlan) {
                onDeletePlan(deletePlanId)
              }
              setDeletePlanId(null)
            }}
          >
            {tc('delete')}
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  )
}
