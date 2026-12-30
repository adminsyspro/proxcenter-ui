'use client'

import { useContext, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { useTranslations, useLocale } from 'next-intl'
import { getDateLocale } from '@/lib/i18n/date'

import {
  Box,
  Chip,
  Collapse,
  IconButton,
  InputAdornment,
  InputBase,
  LinearProgress,
  Paper,
  Skeleton,
  Snackbar,
  Tooltip,
  Typography,
  alpha,
  createTheme,
  ThemeProvider,
  useTheme
} from '@mui/material'
import type { ThemeOptions } from '@mui/material/styles'
import { DataGrid, GridColDef } from '@mui/x-data-grid'

import { useIsVdcTenant } from '@/hooks/useIsVdcTenant'
import { useTaskEvents } from '@/hooks/useTaskEvents'
import { SettingsContext } from '@core/contexts/settingsContext'
import { getThemeTokens } from '@configs/globalThemeTokens'
import { alwaysDarkSurface } from '@/lib/theme/globalThemePalette'
import { useProxCenterTasks } from '@/contexts/ProxCenterTasksContext'
import { useSharedTasks } from '@/hooks/useSharedTasks'
import { useJobs } from '@/hooks/useJobs'
import { useRefreshInterval } from '@/hooks/useRefreshInterval'
import { useLicense } from '@/contexts/LicenseContext'
import { type MergedPCTask } from '@/lib/tasks/mergeSharedTasks'
import { OPEN_TASK_VIEWER_EVENT, type TaskViewerRequest } from '@/lib/tasks/taskViewer'
import { migrationStepText } from '@/lib/tasks/activeMigrations'
import { mergeTaskbarRows } from '@/lib/tasks/orchestratorTaskRows'
import { formatTaskDuration } from '@/lib/tasks/archive'
import TaskDetailDialog from './TaskDetailDialog'
import { migrationFromTaskCenterJob, openMigration } from '@/lib/migration/migrationJobOpen'
import JobDetailDialog from '@/components/tasks/JobDetailDialog'
import {
  PVE_TASK_STOP_PERMISSION,
  jobActionPermission,
  jobActions,
  runJobAction,
  runPveTaskStop
} from '@/lib/tasks/jobActions'
import StopTaskButton from '@/components/tasks/StopTaskButton'
import { triggerUrlDownload } from '@/components/compliance/frameworksTab.helpers'
import ActiveBulkBatchChips from '@/components/tasks/ActiveBulkBatchChips'
import TaskLogButton from '@/components/tasks/TaskLogButton'
import FailureReasonText from '@/components/tasks/FailureReasonText'
import { useTaskFailureReasons } from '@/hooks/useTaskFailureReasons'
import { useMoveTaskProgress } from '@/hooks/useMoveTaskProgress'
import { TASK_POLL_MS } from '@/hooks/useTaskDetail'
import MoveTaskProgress from '@/components/tasks/MoveTaskProgress'
import StopTaskConfirmDialog from '@/components/tasks/StopTaskConfirmDialog'
import { useStopTask, type StopTaskTarget } from '@/hooks/useStopTask'
import { useRBAC } from '@/contexts/RBACContext'
import ConsoleTaskbarEntries from '@/components/console-windows/ConsoleTaskbarEntries'
import { useConsoleWindows } from '@/components/console-windows/ConsoleWindowsProvider'
import {
  TASKBAR_HEADER_HEIGHT,
  TASKBAR_MIN_PANEL_HEIGHT,
  TASKBAR_MAX_PANEL_HEIGHT,
  clampTaskbarPanelHeight,
  panelHeightFromPointer,
  publishTaskbarHeight,
  clearTaskbarHeight,
  readStoredPanelHeight,
  storePanelHeight
} from './taskbarHeight'

// ============================================
// Types
// ============================================

interface TaskEvent {
  id: string
  upid: string
  type: string
  status: string
  startTime: string
  endTime: string | null
  duration: string
  durationSec: number | null
  node: string
  user: string
  description: string
  entity: string | null
  entityName: string | null
  connectionId: string
  connectionName: string
}

// ============================================
// Helpers
// ============================================

// Task type keys for translation
const TASK_TYPE_KEYS: Record<string, string> = {
  qmstart: 'tasks.types.qmstart',
  qmstop: 'tasks.types.qmstop',
  qmshutdown: 'tasks.types.qmshutdown',
  qmreboot: 'tasks.types.qmreboot',
  qmmigrate: 'tasks.types.qmmigrate',
  qmigrate: 'tasks.types.qmigrate',
  qmclone: 'tasks.types.qmclone',
  qmcreate: 'tasks.types.qmcreate',
  qmdestroy: 'tasks.types.qmdestroy',
  qmsnapshot: 'tasks.types.qmsnapshot',
  qmrollback: 'tasks.types.qmrollback',
  qmreset: 'tasks.types.qmreset',
  qmconfig: 'tasks.types.qmconfig',
  resize: 'tasks.types.resize',
  vzstart: 'tasks.types.vzstart',
  vzstop: 'tasks.types.vzstop',
  vzshutdown: 'tasks.types.vzshutdown',
  vzmigrate: 'tasks.types.vzmigrate',
  vzclone: 'tasks.types.vzclone',
  vzsnapshot: 'tasks.types.vzsnapshot',
  vzrollback: 'tasks.types.vzrollback',
  vzdump: 'tasks.types.vzdump',
  vncproxy: 'tasks.types.vncproxy',
  // PVE keeps a shell task running for the whole life of the console, so an
  // unmapped one is the type an operator stares at the longest.
  vncshell: 'tasks.types.vncshell',
  termproxy: 'tasks.types.termproxy',
  spiceproxy: 'tasks.types.spiceproxy',
  spiceshell: 'tasks.types.spiceshell',
  imgcopy: 'tasks.types.imgcopy',
  download: 'tasks.types.download',
  ociregistrypull: 'tasks.types.ociregistrypull',
  aptupdate: 'tasks.types.aptupdate',
  startall: 'tasks.types.startall',
  stopall: 'tasks.types.stopall',
  migrateall: 'tasks.types.migrateall',
}

/** A finished task that did not end OK (WARNINGS count as OK). */
function isFailedStatus(status: string | null | undefined): boolean {
  return !!status && status !== 'running' && status !== 'OK' && !status.includes('WARNINGS')
}

function getStatusColor(status: string): 'success' | 'error' | 'warning' | 'primary' | 'default' {
  if (!status || status === 'running') return 'primary'
  if (status === 'OK') return 'success'
  if (status.includes('WARNINGS')) return 'warning'

return 'error'
}

// Status label keys for translation
const STATUS_LABEL_KEYS: Record<string, string> = {
  running: 'tasks.status.running',
  OK: 'tasks.status.ok',
  stopped: 'tasks.status.stopped',
}

// Full date + time: a task list spanning several days is unreadable when only
// the time is shown, so the day/month/year is always spelled out. Accepts the
// Date produced by the columns' valueGetter as well as a raw ISO string.
function formatDateTime(value: Date | string | null, dateLocale: string): string {
  if (!value) return '—'

  try {
    const date = value instanceof Date ? value : new Date(value)

    // toLocaleString would render "Invalid Date" instead of throwing.
    if (Number.isNaN(date.getTime())) return String(value)

    return date.toLocaleString(dateLocale, {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    })
  } catch {
    return String(value)
  }
}

function pcTaskIcon(task: MergedPCTask): string {
  if (task.icon) return task.icon
  if (task.type === 'upload') return 'ri-upload-2-line'
  if (task.type === 'download') return 'ri-download-2-line'
  if (task.type === 'report') return 'ri-file-pdf-2-line'

  return 'ri-settings-3-line'
}

/** A finished background report: its row offers the PDF. */
function reportDownloadUrl(task: MergedPCTask): string | null {
  return task.type === 'report' && task.status === 'done' && task.downloadUrl ? task.downloadUrl : null
}

function pcTaskStatusLabel(task: MergedPCTask, t: (key: string) => string): string {
  if (task.status === 'running') return t('tasks.status.running')
  if (task.status === 'cancelled' || task.rawStatus === 'cancelled') return t('tasks.status.cancelled')

  return task.status === 'done' ? 'Done' : 'Error'
}

function pcTaskStatusColor(task: MergedPCTask): 'primary' | 'success' | 'default' | 'error' {
  if (task.status === 'running') return 'primary'
  if (task.status === 'done') return 'success'

  return task.status === 'cancelled' ? 'default' : 'error'
}

// ============================================
// Component
// ============================================

interface TasksFooterProps {
  defaultExpanded?: boolean
  maxHeight?: number
}

export default function TasksFooter({
  defaultExpanded = false,
  maxHeight = 250
}: TasksFooterProps) {
  const theme = useTheme()
  // Read without useSettings: the taskbar also renders outside a SettingsProvider
  const globalThemeId = useContext(SettingsContext)?.settings.globalTheme
  const t = useTranslations()
  const locale = useLocale()
  const isVdcTenant = useIsVdcTenant()
  const dateLocale = getDateLocale(locale)

  // Helper functions that use translations
  const formatTaskType = (type: string): string => {
    const key = TASK_TYPE_KEYS[type]
    return key ? t(key) : type
  }

  const getStatusLabel = (status: string): string => {
    if (!status || status === 'running') return t('tasks.status.running')
    if (status === 'OK') return t('tasks.status.ok')
    if (status === 'stopped') return t('tasks.status.stopped')
    return status
  }

  const [activeTab, setActiveTab] = useState<'proxmox' | 'proxcenter'>('proxmox')

  // ProxCenter tasks
  const { tasks: pcTasks, clearDone: clearPCDone, restoreTask, cancelTask, updateTask: updatePcTask } = useProxCenterTasks()
  // A report downloaded from its row leaves the notification bell too.
  const downloadReportRow = (task: MergedPCTask, url: string) => {
    triggerUrlDownload(url)
    updatePcTask(task.id, { dismissed: true })
  }
  const { data: sharedResp, mutate: mutateSharedTasks } = useSharedTasks()

  // Task Center jobs (rolling updates, DRS, replication, Site Recovery) belong
  // on this tab too: they are ProxCenter tasks, not Proxmox ones. Enterprise
  // only, like the Task Center itself.
  //
  // Polled at half the cadence of the shared tasks above, because this footer
  // is mounted on EVERY page: one poll fans out to four orchestrator calls
  // plus one history call per recovery plan. The Task Center page keeps its
  // own faster refresh while it is open (and shares this SWR cache key).
  // useRefreshInterval scales it with the user's global setting and returns 0
  // on a hidden tab.
  const { isEnterprise } = useLicense()
  const jobsRefreshInterval = useRefreshInterval(60000)
  const { data: jobsResp, mutate: mutateJobs } = useJobs(isEnterprise, jobsRefreshInterval)

  const mergedPcTasks: MergedPCTask[] = useMemo(
    () => mergeTaskbarRows(pcTasks, sharedResp?.data ?? [], jobsResp?.data ?? []),
    [pcTasks, sharedResp, jobsResp]
  )

  // A double-click opens the very same dialog as the Task Center table, so the
  // logs and the pause/resume/cancel actions of a job are one click away from
  // any page. Keyed by the job id the row carries.
  const jobsById = useMemo(
    () => new Map<string, any>((jobsResp?.data ?? []).map((j: any) => [j.id, j])),
    [jobsResp]
  )
  const [detailJob, setDetailJob] = useState<any>(null)
  const [jobActionError, setJobActionError] = useState<string | null>(null)

  const openJobDetail = (task: MergedPCTask) => {
    const job = task.jobId ? jobsById.get(task.jobId) : null
    // A migration opens its migrate dialog on the single click already.
    if (!job || job.type === 'migration') return

    setJobActionError(null)
    setDetailJob(job)
  }

  const handleJobAction = async (job: any, action: any) => {
    setJobActionError(null)
    const { ok, error } = await runJobAction(job, action)
    if (!ok) {
      setJobActionError(error ?? null)

      return
    }

    const refreshed = await mutateJobs()
    const fresh = (refreshed as any)?.data?.find((j: any) => j.id === job.id)
    if (fresh) setDetailJob(fresh)
  }
  const pcRunningCount = mergedPcTasks.filter(t => t.status === 'running').length

  // SWR hook for task events
  const { data: tasksRaw, mutate: mutateTasks, isLoading: loading } = useTaskEvents(50)

  // Stop straight from the row (#974). Both tabs share one confirmation and
  // one error snackbar; a successful stop refreshes every list the footer
  // shows, since a single row can be sourced from any of the three.
  const rbac = useRBAC()
  const hasPermission = (permission: string) => rbac?.hasPermission?.(permission) ?? false
  const stop = useStopTask(async () => {
    await Promise.all([mutateTasks(), mutateJobs(), mutateSharedTasks()])
  })

  /** The detail of a row, the step of a shared migration read as the running-tasks menu reads it. */
  const pcTaskDetail = (task: MergedPCTask) => (task.migrationStep ? migrationStepText(k => t(k as any), task.migrationStep) : task.detail) || undefined

  /**
   * What the stop confirmation of a migration offers: its type (a warm run can
   * have its copy removed) and its VMID on the target, from the Task Center
   * row when there is one, from the shared row otherwise.
   */
  const migrationStopChoice = (metadata: any, task: MergedPCTask) => ({
    migrationType: metadata?.migrationType ?? task.migrationType ?? null,
    targetVmid: metadata?.targetVmid ?? task.targetVmid ?? null,
  })

  /**
   * What stopping a ProxCenter row would really do, or null when nothing can
   * be stopped: a finished row, an upload (the browser still owns that one),
   * a replication or a Site Recovery run, or a job the operator may not stop.
   */
  const stopTargetForPcTask = (task: MergedPCTask): StopTaskTarget | null => {
    if (task.status !== 'running') return null

    const job = task.jobId ? jobsById.get(task.jobId) : null

    if (job) {
      if (!jobActions(job).includes('cancel')) return null
      const permission = jobActionPermission(job)
      if (permission && !hasPermission(permission)) return null

      return {
        id: task.id,
        run: opts => runJobAction(job, 'cancel', opts),
        body: job.type === 'migration' ? t('tasks.shared.cancelConfirmStop') : t('tasks.stop.confirmBodyJob'),
        warning: job.type === 'migration' ? t('tasks.shared.cancelConfirmLeftovers') : undefined,
        ...(job.type === 'migration' ? { migration: migrationStopChoice(job.metadata, task) } : {}),
      }
    }

    // An upload this browser is running: stopping it takes the chunk loop down
    // and drops the server's half-written connection to Proxmox. No permission
    // check: it is this user's own transfer, started from this tab.
    if (!task.shared && task.type === 'upload' && task.cancelUrl) {
      return {
        id: task.id,
        run: () => cancelTask(task.id),
        body: t('tasks.stop.confirmBodyUpload'),
      }
    }

    // A shared migration row with no job behind it: the Task Center jobs are
    // Enterprise, this footer is not, so in Community the shared list is the
    // only source of that row. Same cancel route all the same.
    if (task.shared && task.jobId && !hasPermission('vm.migrate')) return null
    if (task.shared && task.jobId) {
      const migration = { id: task.jobId, type: 'migration', metadata: { cancellable: true } }

      return {
        id: task.id,
        run: opts => runJobAction(migration, 'cancel', opts),
        body: t('tasks.shared.cancelConfirmStop'),
        warning: t('tasks.shared.cancelConfirmLeftovers'),
        migration: migrationStopChoice(null, task),
      }
    }

    return null
  }

  /** Same, for a Proxmox task row: one DELETE on the task itself. */
  const stopTargetForTask = (task: TaskEvent): StopTaskTarget | null => {
    if (task.status !== 'running') return null
    if (!hasPermission(PVE_TASK_STOP_PERMISSION)) return null

    return {
      id: task.upid,
      run: () => runPveTaskStop(task.connectionId, task.node, task.upid),
    }
  }

  // Derive tasks from SWR data. Memoised so the DataGrid is not handed brand-new
  // row objects on every render (it keys its internal state on row identity).
  const tasks: TaskEvent[] = useMemo(
    () =>
      (tasksRaw?.data || []).map((e: any) => ({
        id: e.id,
        upid: e.id,
        type: e.type,
        status: e.status,
        startTime: e.ts,
        endTime: e.endTs,
        duration: e.duration,
        durationSec: typeof e.durationSec === 'number' ? e.durationSec : null,
        node: e.node,
        user: e.user,
        description: e.typeLabel || e.message,
        entity: e.entity || null,
        entityName: e.entityName || null,
        connectionId: e.connectionId,
        connectionName: e.connectionName
      })),
    [tasksRaw]
  )

  // Running tasks first; the grid's own sortModel takes precedence once the user
  // clicks a header. Memoised for the same row-identity reason as above.
  const sortedTasks: TaskEvent[] = useMemo(
    () =>
      [...tasks].sort((a, b) => {
        const aRunning = a.status === 'running' ? 0 : 1
        const bRunning = b.status === 'running' ? 0 : 1

        return aRunning - bRunning
      }),
    [tasks]
  )

  // Search over the rows of the open tab (#1225), applied as the operator types.
  const [taskQuery, setTaskQuery] = useState('')
  const query = taskQuery.trim().toLowerCase()

  const filteredTasks: TaskEvent[] = useMemo(
    () =>
      query
        ? sortedTasks.filter(task =>
          [task.description, formatTaskType(task.type), task.type, isVdcTenant ? null : task.node, task.user, task.entity, task.entityName, task.status, task.connectionName]
            .some(v => v?.toLowerCase().includes(query)))
        : sortedTasks,
    // formatTaskType only depends on the locale's messages, carried by t.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sortedTasks, query, t, isVdcTenant]
  )

  const filteredPcTasks: MergedPCTask[] = useMemo(
    () =>
      query
        ? mergedPcTasks.filter(task =>
          [task.label, task.detail, task.startedByName].some(v => v?.toLowerCase().includes(query)))
        : mergedPcTasks,
    [mergedPcTasks, query]
  )

  // A migration row opens the dialog the run was started from, wherever the
  // operator is (lib/migration/migrationJobOpen): the migrate dialog of a
  // single run, the follow-up of its batch for a bulk one. The shared row
  // carries its source and batch; a row of this tab is looked up there.
  const router = useRouter()
  const openMigrationRow = (task: MergedPCTask) => {
    const jobId = task.jobId ?? task.id.replace(/^migration-/, '')
    const known = (sharedResp?.data ?? []).find(st => st.id === jobId)
    const listed = migrationFromTaskCenterJob(jobsById.get(jobId))
    openMigration(
      {
        id: jobId,
        sourceConnectionId: task.sourceConnectionId ?? known?.sourceConnectionId ?? listed?.sourceConnectionId,
        batchId: task.batchId ?? known?.batchId ?? listed?.batchId,
      },
      { restore: restoreTask, navigate: url => router.push(url) },
    )
  }

  // The Task Center lists migrations too, under the same id: those rows are
  // migrations first, whatever path brought them into the bar.
  const isMigrationRow = (task: MergedPCTask) =>
    task.shared || task.id.startsWith('migration-') || (!!task.jobId && jobsById.get(task.jobId)?.type === 'migration')

  const clickPcTask = (task: MergedPCTask) => {
    const reportUrl = reportDownloadUrl(task)
    if (reportUrl) return downloadReportRow(task, reportUrl)
    if (isMigrationRow(task)) return openMigrationRow(task)
    // A row backed by a Task Center job opens its dialog on double-click, like
    // the Proxmox tab: nothing to do on a single click.
    if (task.jobId && jobsById.has(task.jobId)) return
    restoreTask(task.id)
  }

  // State - initialize with defaults, then hydrate from localStorage
  const [expanded, setExpanded] = useState(defaultExpanded)
  const [userHidden, setHidden] = useState(false)
  // Open consoles are reached from this bar: it stays shown while any is open,
  // whatever the user chose (that choice is kept for when they are closed).
  const { state: consoleState, setTaskbarHeight } = useConsoleWindows()
  const hidden = userHidden && consoleState.windows.length === 0
  const [isHydrated, setIsHydrated] = useState(false)
  const [selectedTask, setSelectedTask] = useState<TaskEvent | null>(null)
  const [dialogOpen, setDialogOpen] = useState(false)

  // Why each failed Proxmox task failed (#926), asked only while the list shows.
  const failedTaskRefs = useMemo(
    () => (expanded && !hidden && activeTab === 'proxmox')
      ? sortedTasks
        .filter(task => isFailedStatus(task.status) && task.upid?.startsWith('UPID:') && task.connectionId && task.node)
        .map(task => ({ upid: task.upid, connectionId: task.connectionId, node: task.node }))
      : [],
    [expanded, hidden, activeTab, sortedTasks]
  )
  const failureReasons = useTaskFailureReasons(failedTaskRefs)

  // Progress bar of each running disk or volume move (roadmap#196): its log
  // tail is read at the task detail cadence, only while the rows show (panel
  // open on this tab, browser tab visible), for the rows the search keeps.
  const proxmoxRowsShown = expanded && !hidden && activeTab === 'proxmox'
  const movePollMs = useRefreshInterval(TASK_POLL_MS)
  const moveProgress = useMoveTaskProgress(proxmoxRowsShown ? filteredTasks : [], proxmoxRowsShown ? movePollMs : 0)

  // Panel height (resizable by dragging, #582). `maxHeight` stays the seed
  // so the default appearance is unchanged for users who never drag.
  const [panelHeight, setPanelHeight] = useState(() => {
    if (typeof window === 'undefined') return clampTaskbarPanelHeight(maxHeight)

    return clampTaskbarPanelHeight(readStoredPanelHeight() ?? maxHeight, window.innerHeight)
  })
  const [isResizing, setIsResizing] = useState(false)

  // Hydrate from localStorage after mount (client-side only)
  useEffect(() => {
    const savedExpanded = localStorage.getItem('tasksFooterExpanded')
    const savedHidden = localStorage.getItem('tasksFooterHidden')

    if (savedExpanded !== null) {
      setExpanded(savedExpanded === 'true')
    }

    if (savedHidden !== null) {
      setHidden(savedHidden === 'true')
    }

    setIsHydrated(true)
  }, [])

  // Communicate taskbar height to layout via CSS custom property
  useEffect(() => {
    if (!isHydrated) return
    let height = 0
    if (!hidden) {
      height = expanded ? TASKBAR_HEADER_HEIGHT + panelHeight : TASKBAR_HEADER_HEIGHT
    }
    publishTaskbarHeight(height)
    return () => {
      clearTaskbarHeight()
    }
  }, [hidden, expanded, panelHeight, isHydrated])

  // Maximized console windows stop above the header row; the unfolded panel
  // covers them. Measured (header and the bar's top border): its content sets
  // its height, not TASKBAR_HEADER_HEIGHT.
  const barRef = useRef<HTMLDivElement>(null)
  const headerRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const header = headerRef.current

    if (!isHydrated || hidden || !header) {
      setTaskbarHeight(0)

      return
    }

    if (typeof ResizeObserver === 'undefined') {
      setTaskbarHeight(TASKBAR_HEADER_HEIGHT)

      return
    }

    const observer = new ResizeObserver(() =>
      setTaskbarHeight(Math.ceil(header.getBoundingClientRect().height + (barRef.current?.clientTop ?? 0)))
    )

    observer.observe(header)

    return () => observer.disconnect()
  }, [hidden, isHydrated, setTaskbarHeight])

  // Drag resize: document-level listeners only while a drag is in flight.
  // Mirrors the inventory tree resizer (page.tsx), transposed to vertical.
  useEffect(() => {
    if (!isResizing) return

    const handleMouseMove = (e: MouseEvent) => {
      setPanelHeight(panelHeightFromPointer(e.clientY, window.innerHeight))
    }

    const handleMouseUp = () => {
      setIsResizing(false)
    }

    // Lock selection + cursor for the whole drag, restoring previous values.
    const prevUserSelect = document.body.style.userSelect
    const prevCursor = document.body.style.cursor
    document.body.style.userSelect = 'none'
    document.body.style.cursor = 'ns-resize'

    // Marker consumed by StyledMain and the inventory page to suppress their
    // 0.2s taskbar-height transitions while dragging (they would lag the bar).
    document.documentElement.setAttribute('data-taskbar-resizing', '')

    document.addEventListener('mousemove', handleMouseMove)
    document.addEventListener('mouseup', handleMouseUp)

    return () => {
      document.removeEventListener('mousemove', handleMouseMove)
      document.removeEventListener('mouseup', handleMouseUp)
      document.body.style.userSelect = prevUserSelect
      document.body.style.cursor = prevCursor
      document.documentElement.removeAttribute('data-taskbar-resizing')
    }
  }, [isResizing])

  // Persiste la hauteur du panneau. Écrit une fois par redimensionnement
  // (au relâchement), pas à chaque mousemove.
  useEffect(() => {
    if (!isHydrated || isResizing) return
    storePanelHeight(panelHeight)
  }, [isResizing, panelHeight, isHydrated])

  // Re-clamp when the window shrinks so the bar cannot swallow the screen.
  useEffect(() => {
    const handleWindowResize = () => {
      setPanelHeight(prev => clampTaskbarPanelHeight(prev, window.innerHeight))
    }

    window.addEventListener('resize', handleWindowResize)
    return () => window.removeEventListener('resize', handleWindowResize)
  }, [])

  // Persist state
  useEffect(() => {
    if (isHydrated) {
      localStorage.setItem('tasksFooterExpanded', String(expanded))
    }
  }, [expanded, isHydrated])

  useEffect(() => {
    if (isHydrated) {
      localStorage.setItem('tasksFooterHidden', String(userHidden))
    }
  }, [userHidden, isHydrated])

  // A dialog that just started a task asks for its viewer (#1392): the task is
  // shown as running straight away, the viewer then polls its real state.
  useEffect(() => {
    const onOpenTask = (e: Event) => {
      const req = (e as CustomEvent<TaskViewerRequest>).detail
      if (!req?.upid) return
      setSelectedTask({
        id: req.upid,
        upid: req.upid,
        type: req.type,
        status: 'running',
        startTime: new Date().toISOString(),
        endTime: null,
        duration: '',
        durationSec: null,
        node: req.node,
        user: req.user,
        description: req.description,
        entity: req.entity,
        entityName: null,
        connectionId: req.connectionId,
        connectionName: '',
      })
      setDialogOpen(true)
    }

    window.addEventListener(OPEN_TASK_VIEWER_EVENT, onOpenTask)

    return () => window.removeEventListener(OPEN_TASK_VIEWER_EVENT, onOpenTask)
  }, [])

  // Handlers
  const handleToggleExpand = () => {
    setExpanded(prev => !prev)
  }

  const handleResizeStart = (e: React.MouseEvent) => {
    // stopPropagation: a drag on the handle must not toggle the header's
    // onClick={handleToggleExpand} underneath.
    e.preventDefault()
    e.stopPropagation()
    setIsResizing(true)
  }

  const handleResizeKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
    e.preventDefault()
    e.stopPropagation()
    const delta = e.key === 'ArrowUp' ? 24 : -24
    setPanelHeight(prev => clampTaskbarPanelHeight(prev + delta, window.innerHeight))
  }

  const handleHide = () => {
    setHidden(true)
  }

  const handleShow = () => {
    setHidden(false)
  }

  const handleRowDoubleClick = (params: any) => {
    setSelectedTask(params.row)
    setDialogOpen(true)
  }

  const handleCloseDialog = () => {
    setDialogOpen(false)
    setSelectedTask(null)
  }

  // Count running tasks
  const runningCount = tasks.filter(t => t.status === 'running').length
  const errorCount = tasks.filter(t => isFailedStatus(t.status)).length

  // Always-dark theme for the taskbar (must stay dark even in light mode)
  // Inherit typography from the current theme so fonts match the rest of the app
  const bar = useMemo(() => alwaysDarkSurface(getThemeTokens(globalThemeId)), [globalThemeId])

  const darkTaskbarTheme = useMemo(() => createTheme({
    palette: {
      mode: 'dark',
      background: { paper: bar.solid, default: bar.solidBg },
      text: { primary: bar.ink(0.9), secondary: bar.ink(0.7) },
      divider: bar.ink(0.12),
      // The data grid paints its rows from this colour: transparent on a glass bar
      ...(bar.backdrop && { DataGrid: { bg: 'transparent' } }),
    } as ThemeOptions['palette'],
    typography: theme.typography,
  }), [theme.typography, bar])

  // Columns
  const columns: GridColDef[] = [
    {
      field: 'startTime',
      headerName: t('tasks.columns.start'),
      // Wide enough for the longest locale rendering without truncation: en-US
      // adds AM/PM ("07/29/2026, 02:10:34 AM") and ko-KR uses double-width CJK
      // ("2026. 7. 29. 오전 02:10:34").
      width: 200,
      // type + Date valueGetter: without them the grid treats the ISO string as
      // text, so sorting is lexicographic and the filter panel offers "contains"
      // against the raw ISO value instead of date operators.
      type: 'dateTime',
      valueGetter: (value) => (value ? new Date(value) : null),
      renderCell: (params) => (
        <Typography variant="caption" noWrap>
          {formatDateTime(params.value, dateLocale)}
        </Typography>
      )
    },
    {
      field: 'endTime',
      headerName: t('tasks.columns.end'),
      width: 200,
      type: 'dateTime',
      valueGetter: (value) => (value ? new Date(value) : null),
      renderCell: (params) => (
        <Typography variant="caption" noWrap>
          {formatDateTime(params.value, dateLocale)}
        </Typography>
      )
    },
    {
      // Same reading as the task archive: "5s", "2m 5s", "1h 3m".
      field: 'durationSec',
      headerName: t('tasks.columns.duration'),
      width: 100,
      type: 'number',
      align: 'right',
      headerAlign: 'right',
      renderCell: (params) => (
        <Typography variant="caption" noWrap>
          {params.value === null || params.value === undefined ? '—' : formatTaskDuration(params.value)}
        </Typography>
      )
    },
    // A vDC tenant neither chooses nor reads its hosts: no host column.
    ...(isVdcTenant ? [] : [{
      field: 'node',
      headerName: t('tasks.columns.node'),
      // Node names are uppercase hostnames, which are wider than the average
      // glyph: "PROXMOX-STORE-GRA4" alone needs ~182px once the icon, gap and
      // cell padding are counted. Sized for ~28 characters; anything longer
      // still falls back to the title tooltip.
      width: 240,
      renderCell: (params) => (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
          <img src="/images/proxmox-logo-dark.svg" alt="" style={{ width: 14, height: 14, opacity: 0.7, flexShrink: 0 }} />
          <Typography variant="caption" noWrap title={params.value}>
            {params.value}
          </Typography>
        </Box>
      )
    } as GridColDef]),
    {
      field: 'entity',
      headerName: t('tasks.columns.target'),
      // Stays flexible: a VM name plus its vmid has no bounded length, so it
      // absorbs leftover width instead of guessing. The floor is raised so it
      // does not collapse to an unreadable sliver on a narrow viewport.
      flex: 1,
      minWidth: 220,
      renderCell: (params) => {
        const name = params.row.entityName
        const vmid = params.value

        if (!vmid || vmid === params.row.node) return <Typography variant="caption" sx={{ opacity: 0.3 }}>—</Typography>

        return (
          <Typography variant="caption" noWrap title={name ? `${name} (${vmid})` : vmid}>
            {name ? (
              <>{name} <span style={{ opacity: 0.5 }}>({vmid})</span></>
            ) : vmid}
          </Typography>
        )
      }
    },
    {
      field: 'user',
      headerName: t('tasks.columns.user'),
      width: 150,
      renderCell: (params) => (
        <Typography variant="caption" noWrap title={params.value}>
          {params.value}
        </Typography>
      )
    },
    {
      field: 'description',
      headerName: t('tasks.columns.description'),
      flex: 2,
      minWidth: 200,
      renderCell: (params) => (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, height: '100%' }}>
          <Typography variant="caption" noWrap title={params.value} sx={{ flexShrink: 0, maxWidth: '50%' }}>
            {params.value || formatTaskType(params.row.type)}
          </Typography>
          <FailureReasonText reason={failureReasons[params.row.upid]} />
        </Box>
      )
    },
    {
      field: 'status',
      headerName: t('tasks.columns.status'),
      // A failed Proxmox task puts its whole error string here (e.g. "command
      // 'apt-get update' failed: exit code 100"), which is unbounded, hence
      // the title below, since no width fits every message.
      width: 180,
      align: 'right',
      headerAlign: 'right',
      renderCell: (params) => {
        const status = params.value || 'running'
        const color = getStatusColor(status)
        const isRunning = status === 'running'
        const move = isRunning ? moveProgress[params.row.upid] : undefined

        if (move) return <MoveTaskProgress progress={move} />

        return (
          <Chip
            size="small"
            label={getStatusLabel(status)}
            title={getStatusLabel(status)}
            color={color}
            variant={isRunning ? 'outlined' : 'filled'}
            sx={{
              height: 20,
              fontSize: '0.7rem',
              '& .MuiChip-icon': { ml: 0.5, mr: -0.25 },
              '& .MuiChip-label': { px: 1 }
            }}
            icon={isRunning ? (
              <i
                className="ri-loader-4-line"
                style={{
                  fontSize: 12,
                  animation: 'spin 1s linear infinite'
                }}
              />
            ) : undefined}
          />
        )
      }
    },
    {
      // Stop, on the row itself (#974): the same DELETE the detail dialog has
      // always sent, without making the operator open it first. Only a running
      // task shows it, and only for someone the route would not answer 403.
      field: 'stop',
      headerName: '',
      width: 56,
      sortable: false,
      filterable: false,
      disableColumnMenu: true,
      align: 'center',
      headerAlign: 'center',
      renderCell: (params) => {
        const target = stopTargetForTask(params.row)
        if (target) return <StopTaskButton stopping={stop.isStopping(target.id)} onClick={() => stop.ask(target)} />

        // A failed task offers its log right on the row (#926).
        if (!isFailedStatus(params.row.status)) return null

        return <TaskLogButton connectionId={params.row.connectionId} upid={params.row.upid} node={params.row.node} status={params.row.status} />
      }
    }
  ]

  // Don't render anything until hydrated to avoid flash
  if (!isHydrated) {
    return null
  }

  // If completely hidden, show a small button to restore
  if (hidden) {
    return (
      <Box
        sx={{
          position: 'fixed',
          bottom: 16,
          right: 16,
          zIndex: 1200
        }}
      >
        <Tooltip title={t('tasks.showTasks')}>
          <IconButton
            onClick={handleShow}
            sx={{
              bgcolor: 'background.paper',
              boxShadow: 2,
              '&:hover': { bgcolor: 'action.hover' }
            }}
          >
            <i className="ri-terminal-box-line" style={{ fontSize: 20 }} />
            {runningCount > 0 && (
              <Box
                sx={{
                  position: 'absolute',
                  top: -4,
                  right: -4,
                  bgcolor: 'primary.main',
                  color: 'primary.contrastText',
                  borderRadius: '50%',
                  width: 18,
                  height: 18,
                  fontSize: 11,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center'
                }}
              >
                {runningCount}
              </Box>
            )}
          </IconButton>
        </Tooltip>
      </Box>
    )
  }

  return (
    <>
    <ThemeProvider theme={darkTaskbarTheme}>
      <Paper
        ref={barRef}
        elevation={0}
        sx={{
          position: 'fixed',
          bottom: 0,
          left: 0,
          right: 0,
          zIndex: 1200, // Above sidebar (1100)
          borderRadius: 0,
          borderTop: `1px solid ${bar.line}`,
          bgcolor: bar.paper,
          backdropFilter: bar.backdrop,
          backgroundImage: 'none',
          color: bar.ink(0.9),
          colorScheme: 'dark',
        }}
      >
        {/* Drag handle (#582): absolute overlay on the top edge, contributes
            0px to the bar's height. Only rendered when expanded: a collapsed
            bar has nothing to resize. */}
        {expanded && (
          <Box
            onMouseDown={handleResizeStart}
            onKeyDown={handleResizeKeyDown}
            role="separator"
            aria-orientation="horizontal"
            aria-label={t('tasks.resizePanel')}
            aria-valuenow={panelHeight}
            aria-valuemin={TASKBAR_MIN_PANEL_HEIGHT}
            aria-valuemax={TASKBAR_MAX_PANEL_HEIGHT}
            tabIndex={0}
            sx={{
              position: 'absolute',
              top: 0,
              left: 0,
              right: 0,
              height: 6,
              zIndex: 1, // above the header row
              cursor: 'ns-resize',
              bgcolor: 'transparent',
              transition: 'background-color 0.15s',
              '&:hover': {
                bgcolor: alpha(darkTaskbarTheme.palette.primary.main, 0.5)
              },
              '&:focus-visible': {
                outline: 'none',
                bgcolor: alpha(darkTaskbarTheme.palette.primary.main, 0.5)
              },
              ...(isResizing && {
                bgcolor: alpha(darkTaskbarTheme.palette.primary.main, 0.7),
                '&:hover': { bgcolor: alpha(darkTaskbarTheme.palette.primary.main, 0.7) }
              })
            }}
          />
        )}
        {/* Header */}
        <Box
          ref={headerRef}
          onClick={handleToggleExpand}
          sx={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            px: 2,
            py: 0.75,
            cursor: 'pointer',
            bgcolor: bar.bg,
            borderBottom: expanded ? '1px solid' : 'none',
            borderColor: bar.ink(0.12),
            '&:hover': {
              bgcolor: '#1a1a2e'
            }
          }}
        >
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flex: 1, minWidth: 0, mr: 1, '& > :not(.console-taskbar-entries)': { flexShrink: 0 } }}>
            <i
              className={expanded ? 'ri-arrow-down-s-line' : 'ri-arrow-up-s-line'}
              style={{ fontSize: 18, opacity: 0.7 }}
            />
            {/* Tab toggle */}
            <Box sx={{ display: 'flex', gap: 0, borderRadius: 1, overflow: 'hidden', border: `1px solid ${bar.ink(0.15)}` }}>
              <Box
                onClick={(e) => { e.stopPropagation(); setActiveTab('proxmox') }}
                sx={{
                  px: 1.25, py: 0.25, cursor: 'pointer', fontSize: '0.75rem', fontWeight: 600,
                  bgcolor: activeTab === 'proxmox' ? bar.ink(0.12) : 'transparent',
                  opacity: activeTab === 'proxmox' ? 1 : 0.5,
                  '&:hover': { opacity: 1 },
                  display: 'flex', alignItems: 'center', gap: 0.5,
                }}
              >
                <img src="/images/proxmox-logo-dark.svg" alt="" style={{ height: 14, width: 'auto' }} />{' '}
                Proxmox
              </Box>
              <Box
                onClick={(e) => { e.stopPropagation(); setActiveTab('proxcenter') }}
                sx={{
                  px: 1.25, py: 0.25, cursor: 'pointer', fontSize: '0.75rem', fontWeight: 600,
                  bgcolor: activeTab === 'proxcenter' ? bar.ink(0.12) : 'transparent',
                  opacity: activeTab === 'proxcenter' ? 1 : 0.5,
                  '&:hover': { opacity: 1 },
                  display: 'flex', alignItems: 'center', gap: 0.5,
                  borderLeft: `1px solid ${bar.ink(0.15)}`,
                }}
              >
                <img src="/images/proxcenter-logo-dark.svg" alt="" style={{ height: 14, width: 'auto' }} />
                ProxCenter
                {pcRunningCount > 0 && (
                  <Box sx={{
                    bgcolor: 'primary.main', color: 'primary.contrastText', borderRadius: '50%',
                    width: 16, height: 16, fontSize: 10, fontWeight: 700,
                    display: 'flex', alignItems: 'center', justifyContent: 'center', ml: 0.25,
                  }}>
                    {pcRunningCount}
                  </Box>
                )}
              </Box>
            </Box>
            {/* Search: a click or a key in the field must not toggle the panel. */}
            <InputBase
              value={taskQuery}
              onChange={(e) => {
                setTaskQuery(e.target.value)
                if (!expanded) setExpanded(true)
              }}
              onClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                e.stopPropagation()
                if (e.key === 'Escape') setTaskQuery('')
              }}
              placeholder={t('tasks.search')}
              inputProps={{ 'aria-label': t('tasks.search') }}
              startAdornment={
                <InputAdornment position="start" sx={{ color: 'inherit', mr: 0.5 }}>
                  <i className="ri-search-line" style={{ fontSize: 14, opacity: 0.6 }} />
                </InputAdornment>
              }
              endAdornment={taskQuery ? (
                <InputAdornment position="end">
                  <IconButton
                    size="small"
                    aria-label={t('tasks.clearSearch')}
                    onClick={(e) => { e.stopPropagation(); setTaskQuery('') }}
                    sx={{ p: 0.25 }}
                  >
                    <i className="ri-close-line" style={{ fontSize: 14 }} />
                  </IconButton>
                </InputAdornment>
              ) : null}
              sx={{
                width: 260,
                // Next to the Proxmox | ProxCenter toggle, same height (22px).
                ml: '-6px',
                px: 1,
                height: 22,
                fontSize: '0.75rem',
                color: 'inherit',
                borderRadius: 1,
                border: `1px solid ${bar.ink(0.15)}`,
                bgcolor: bar.ink(0.04),
                '&.Mui-focused': { borderColor: bar.ink(0.4) },
              }}
            />
            {activeTab === 'proxmox' && (
              <>
                <Chip
                  size="small"
                  label={query ? `${filteredTasks.length} / ${tasks.length}` : tasks.length}
                  sx={{
                    height: 18,
                    fontSize: '0.7rem',
                    '& .MuiChip-label': { px: 0.75 }
                  }}
                />
                {runningCount > 0 && (
                  <Chip
                    size="small"
                    label={`${runningCount} ${t('tasks.inProgress')}`}
                    variant="outlined"
                    icon={<i className="ri-loader-4-line" style={{ fontSize: 12, animation: 'spin 1s linear infinite', color: 'inherit' }} />}
                    sx={{
                      height: 18,
                      fontSize: '0.7rem',
                      gap: 0.5,
                      color: theme.palette.primary.main,
                      borderColor: alpha(theme.palette.primary.main, 0.5),
                      '& .MuiChip-icon': { ml: 0.5, mr: -0.25, color: theme.palette.primary.main },
                      '& .MuiChip-label': { px: 0.75 }
                    }}
                  />
                )}
                {errorCount > 0 && (
                  <Chip
                    size="small"
                    label={`${errorCount} ${errorCount > 1 ? t('tasks.errors') : t('tasks.error')}`}
                    color="error"
                    sx={{
                      height: 18,
                      fontSize: '0.7rem',
                      '& .MuiChip-label': { px: 0.75 }
                    }}
                  />
                )}
              </>
            )}
            {activeTab === 'proxcenter' && mergedPcTasks.length > 0 && (
              <Chip
                size="small"
                label={query ? `${filteredPcTasks.length} / ${mergedPcTasks.length}` : mergedPcTasks.length}
                sx={{
                  height: 18,
                  fontSize: '0.7rem',
                  '& .MuiChip-label': { px: 0.75 }
                }}
              />
            )}
            {/* Bulk migrations in flight, whatever the tab (roadmap#53). */}
            <ActiveBulkBatchChips />
            {/* Open consoles (task bar consoles): after the counters, scrolling when they overflow. */}
            <ConsoleTaskbarEntries />
          </Box>

          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
            {/* This panel shows the latest tasks only; the archive has the node history (#1225). */}
            {hasPermission('events.view') && (
              <Tooltip title={t('tasks.openArchive')}>
                <IconButton
                  size="small"
                  component={Link}
                  href="/operations/events?view=archive"
                  aria-label={t('tasks.openArchive')}
                  onClick={(e: React.MouseEvent) => e.stopPropagation()}
                >
                  <i className="ri-history-line" style={{ fontSize: 16 }} />
                </IconButton>
              </Tooltip>
            )}
            <Tooltip title={t('tasks.refresh')}>
              <IconButton
                size="small"
                onClick={(e) => { e.stopPropagation(); void mutateTasks(); }}
              >
                <i className="ri-refresh-line" style={{ fontSize: 16 }} />
              </IconButton>
            </Tooltip>
            <Tooltip title={expanded ? t('tasks.collapse') : t('tasks.expand')}>
              <IconButton size="small" onClick={(e) => { e.stopPropagation(); handleToggleExpand(); }}>
                <i className={expanded ? 'ri-subtract-line' : 'ri-add-line'} style={{ fontSize: 16 }} />
              </IconButton>
            </Tooltip>
            {/* Hiding does nothing while consoles are open: the bar is their only way back. */}
            {consoleState.windows.length === 0 && (
              <Tooltip title={t('tasks.hideTasks')}>
                <IconButton size="small" onClick={(e) => { e.stopPropagation(); handleHide(); }}>
                  <i className="ri-close-line" style={{ fontSize: 16 }} />
                </IconButton>
              </Tooltip>
            )}
          </Box>
        </Box>

        {/* Content */}
        <Collapse in={expanded}>
          {/* ProxCenter tasks tab */}
          {activeTab === 'proxcenter' && (
            <Box sx={{ height: panelHeight, overflow: 'auto', bgcolor: bar.panel }}>
              {mergedPcTasks.length === 0 ? (
                <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%', opacity: 0.4 }}>
                  <Typography variant="body2">No ProxCenter tasks</Typography>
                </Box>
              ) : (
                <>
                  {filteredPcTasks.map((task) => (
                    <Box
                      key={task.id}
                      onDoubleClick={() => openJobDetail(task)}
                      onClick={() => clickPcTask(task)}
                      sx={{
                        // Same row height as the compact DataGrid of the
                        // Proxmox tab (36px), so both tabs read as one list.
                        px: 2, py: 0, minHeight: 36,
                        borderBottom: `1px solid ${bar.ink(0.08)}`,
                        display: 'flex', alignItems: 'center', gap: 2,
                        cursor: 'pointer',
                        '&:hover': { bgcolor: bar.ink(0.06) },
                      }}
                    >
                      {/* Icon */}
                      <i className={pcTaskIcon(task)} style={{ fontSize: 16, opacity: 0.6, flexShrink: 0 }} />
                      {/* Label, detail and initiator on ONE line: stacked
                          Typographies made every row two or three lines tall. */}
                      <Box sx={{ flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 1 }}>
                        <Typography variant="caption" sx={{ fontWeight: 600, flexShrink: 0, maxWidth: '45%' }} noWrap>
                          {task.label}
                        </Typography>
                        {pcTaskDetail(task) && (
                          <Typography variant="caption" sx={{ opacity: 0.5, fontSize: '0.65rem', flex: 1, minWidth: 0 }} noWrap>
                            {pcTaskDetail(task)}
                          </Typography>
                        )}
                        {task.shared && task.readOnly && task.startedByName && (
                          <Typography variant="caption" sx={{ opacity: 0.5, fontSize: '0.65rem', flexShrink: 0 }} noWrap>
                            {t('tasks.shared.startedBy', { name: task.startedByName })}
                          </Typography>
                        )}
                      </Box>
                      {/* Progress */}
                      <Box sx={{ width: 120, flexShrink: 0 }}>
                        {task.status === 'running' ? (
                          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                            <LinearProgress
                              variant={task.progress > 0 ? 'determinate' : 'indeterminate'}
                              value={task.progress > 0 ? task.progress : undefined}
                              sx={{ flex: 1, height: 4, borderRadius: 1 }}
                            />
                            {task.progress > 0 && (
                              <Typography variant="caption" sx={{ fontSize: '0.65rem', fontWeight: 700, minWidth: 28, textAlign: 'right' }}>
                                {task.progress}%
                              </Typography>
                            )}
                          </Box>
                        ) : null}
                      </Box>
                      {/* Status */}
                      <Chip
                        size="small"
                        label={pcTaskStatusLabel(task, t)}
                        color={pcTaskStatusColor(task)}
                        variant={task.status === 'running' ? 'outlined' : 'filled'}
                        icon={task.status === 'running' ? (
                          <i className="ri-loader-4-line" style={{ fontSize: 12, animation: 'spin 1s linear infinite' }} />
                        ) : undefined}
                        sx={{ height: 20, fontSize: '0.7rem', '& .MuiChip-icon': { ml: 0.5, mr: -0.25 }, '& .MuiChip-label': { px: 1 } }}
                      />
                      {/* Stop (#974). The width is held whatever the row can
                          do, so the status chips stay aligned in the column. */}
                      <Box sx={{ width: 30, flexShrink: 0, display: 'flex', justifyContent: 'flex-end' }}>
                        {(() => {
                          const reportUrl = reportDownloadUrl(task)
                          if (reportUrl) {
                            return (
                              <Tooltip title={t('compliance.frameworks.reportDownload')}>
                                <IconButton
                                  size="small"
                                  aria-label={t('compliance.frameworks.reportDownload')}
                                  onClick={event => { event.stopPropagation(); downloadReportRow(task, reportUrl) }}
                                  sx={{ color: 'primary.main' }}
                                >
                                  <i className="ri-download-2-line" style={{ fontSize: 16 }} />
                                </IconButton>
                              </Tooltip>
                            )
                          }
                          const target = stopTargetForPcTask(task)
                          if (!target) return null

                          return <StopTaskButton stopping={stop.isStopping(target.id)} onClick={() => stop.ask(target)} />
                        })()}
                      </Box>
                    </Box>
                  ))}
                  {mergedPcTasks.some(t => t.status !== 'running' && !t.shared) && (
                    <Box sx={{ px: 2, py: 0.75, display: 'flex', justifyContent: 'flex-end' }}>
                      <Typography
                        variant="caption"
                        onClick={(e) => { e.stopPropagation(); clearPCDone() }}
                        sx={{ opacity: 0.4, cursor: 'pointer', '&:hover': { opacity: 0.8 }, fontSize: '0.65rem' }}
                      >
                        Clear completed
                      </Typography>
                    </Box>
                  )}
                </>
              )}
            </Box>
          )}
          {/* Proxmox tasks tab */}
          <Box sx={{ height: panelHeight, display: activeTab === 'proxmox' ? 'block' : 'none', bgcolor: bar.panel }}>
            {loading ? (
              <Box sx={{ p: 2 }}>
                {[...new Array(5)].map((_, i) => (
                  <Skeleton key={i} height={32} sx={{ my: 0.5 }} />
                ))}
              </Box>
            ) : (
              <DataGrid
                rows={filteredTasks}
                columns={columns}
                density="compact"
                disableRowSelectionOnClick
                disableColumnMenu={false}
                hideFooter
                onRowDoubleClick={handleRowDoubleClick}
                getRowClassName={(params) => {
                  if (params.row.status === 'running') return 'row-running'
                  if (isFailedStatus(params.row.status)) return 'row-error'

return ''
                }}
                sx={{
                  border: 'none',
                  '--DataGrid-rowBorderColor': bar.ink(0.08),
                  '--DataGrid-containerBackground': bar.panel,
                  '& .MuiDataGrid-columnHeaders': {
                    bgcolor: bar.bg,
                    borderBottom: `1px solid ${bar.ink(0.08)}`,
                    minHeight: '36px !important',
                    maxHeight: '36px !important',
                  },
                  '& .MuiDataGrid-columnSeparator': {
                    opacity: 0.3,
                  },
                  '& .MuiDataGrid-columnHeaderTitle': {
                    fontSize: '0.75rem',
                    fontWeight: 600
                  },
                  '& .MuiDataGrid-row': {
                    cursor: 'pointer',
                    '&:hover': {
                      bgcolor: alpha(theme.palette.primary.main, 0.04)
                    }
                  },
                  '& .MuiDataGrid-cell': {
                    py: 0.5,
                    borderTop: 'none',
                    borderBottom: `1px solid ${bar.ink(0.08)}`,
                  },
                  '& .MuiDataGrid-filler > div': {
                    borderTop: 'none',
                  },
                  '& .row-running': {
                    bgcolor: alpha(theme.palette.primary.main, 0.05)
                  },
                  '& .row-error': {
                    bgcolor: alpha(theme.palette.error.main, 0.05)
                  },
                  '& .MuiDataGrid-virtualScroller': {
                    '&::-webkit-scrollbar': {
                      width: 8,
                      height: 8
                    },
                    '&::-webkit-scrollbar-thumb': {
                      bgcolor: 'rgba(255,255,255,0.1)',
                      borderRadius: 4
                    }
                  }
                }}
              />
            )}
          </Box>
        </Collapse>
      </Paper>

      {/* CSS for spinner animation */}
      <style jsx global>{`
        @keyframes spin {
          from { transform: rotate(0deg); }
          to { transform: rotate(360deg); }
        }
      `}</style>
    </ThemeProvider>

    {/* Stop confirmation and its failures: outside the dark ThemeProvider, like
        the dialogs below, so they follow the user's theme. */}
    <StopTaskConfirmDialog
      open={!!stop.target}
      busy={stop.busy}
      body={stop.target?.body}
      warning={stop.target?.warning}
      migration={stop.target?.migration}
      onKeep={stop.dismiss}
      onConfirm={stop.confirm}
    />
    <Snackbar
      open={!!stop.error}
      autoHideDuration={6000}
      onClose={stop.clearError}
      message={stop.error}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
    />

    {/* Shared Task Detail Dialog - outside dark ThemeProvider so it follows user theme */}
    <JobDetailDialog
      open={!!detailJob}
      job={detailJob}
      onClose={() => setDetailJob(null)}
      onAction={handleJobAction}
      actionError={jobActionError}
      isEnterprise={isEnterprise}
      t={t}
    />

    {/* Task Detail Dialog - outside dark ThemeProvider so it follows user theme */}
    {selectedTask && (
      <TaskDetailDialog
        open={dialogOpen}
        task={{
          id: selectedTask.upid,    // TaskDetailDialog uses task.id
          upid: selectedTask.upid,
          type: selectedTask.type,
          typeLabel: selectedTask.description || formatTaskType(selectedTask.type),
          status: selectedTask.status,
          node: selectedTask.node,
          user: selectedTask.user,
          entity: selectedTask.entityName
            ? `${selectedTask.entityName} (${selectedTask.entity})`
            : selectedTask.entity,
          startTime: selectedTask.startTime,
          endTime: selectedTask.endTime,
          duration: selectedTask.duration,
          connectionId: selectedTask.connectionId,
          connectionName: selectedTask.connectionName
        }}
        onClose={handleCloseDialog}
      />
    )}
    </>
  )
}
