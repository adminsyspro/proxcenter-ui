'use client'
import { useMemo, useState } from 'react'
import {
  Box,
  IconButton,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TablePagination,
  TableRow,
  TableSortLabel,
  TextField,
  Tooltip,
  Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import { usePaginationLabels } from './usePaginationLabels'
import type { ColumnDef, KindDef } from '@/lib/k8s/resourceKinds'
import { KindIcon } from './KindIcon'
import { quotaUseText } from '@/lib/k8s/quotaDetail'
import type { ResourceListItem } from '@/lib/k8s/types'
import { cellValue, formatGiB, sortItems } from '@/lib/k8s/tableColumns'
import { relativeAge } from '@/lib/k8s/overviewCharts'
import { utilizationColor } from '@/lib/k8s/metrics'
import { NODE_OP_ICONS, drainStateOf, type DrainRowState } from '@/lib/k8s/nodeOpsClient'
import { podListPreview } from '@/lib/k8s/nodeDrain'
import { useTooltipSlotProps } from '@/lib/ui/tooltipSlotProps'
import { actionsFor, WORKLOAD_ACTION_ICONS, type WorkloadAction } from '@/lib/k8s/workloadActions'
import { podCanOpen, podIsRunning, type PodAccessMode, type PodShells } from './podAccess/podAccessUi'
import K8sSpinner from '@/components/k8s/K8sSpinner'

/** Rows per page of a resource table; the pager shows past the first size. */
const PAGE_SIZES = [25, 50, 100]

/** Renders a 0-100 percentage summary value as a compact usage bar. */
/** The colour of a gauge: the column's own thresholds when it sets them, the utilization ones otherwise. */
export function progressColor(n: number, thresholds?: ColumnDef['thresholds']): string {
  if (!thresholds) return utilizationColor(n)
  if (n >= thresholds.crit) return utilizationColor(100)
  if (n >= thresholds.warn) return utilizationColor(80)
  return utilizationColor(0)
}

/**
 * A usage gauge. Without a figure yet (a node that just joined, before its
 * first metrics) the row keeps the same gauge, empty, with n/a.
 */
function ProgressCell({ value, thresholds }: Readonly<{ value: string; thresholds?: ColumnDef['thresholds'] }>) {
  const n = Number.parseFloat(value)
  const known = Number.isFinite(n)
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 120 }}>
      <Box
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        {...(known ? { 'aria-valuenow': n } : { 'aria-valuetext': 'n/a' })}
        sx={{ flex: 1, height: 6, borderRadius: 3, bgcolor: 'action.hover', overflow: 'hidden' }}
      >
        {known && <Box sx={{ width: `${Math.max(0, Math.min(100, n))}%`, height: '100%', bgcolor: progressColor(n, thresholds) }} />}
      </Box>
      <Box sx={{ fontSize: '0.72rem', opacity: known ? 0.8 : 0.4, width: 32, textAlign: 'right', flexShrink: 0 }}>{known ? `${n}%` : 'n/a'}</Box>
    </Box>
  )
}

/** One quota column of a namespace (CPU, memory, pods): its bar, then "used / hard". */
function QuotaUseCell({ value, text, thresholds }: Readonly<{ value: string; text: string; thresholds?: ColumnDef['thresholds'] }>) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }} data-testid="quota-cell">
      <Box sx={{ flex: 1, minWidth: 90 }}><ProgressCell value={value} thresholds={thresholds} /></Box>
      <Typography variant="caption" noWrap sx={{ color: 'text.secondary', flexShrink: 0 }}>{text}</Typography>
    </Box>
  )
}

interface ResourceTableProps {
  kind: KindDef
  items: ResourceListItem[]
  onRowClick: (item: ResourceListItem) => void
  /** hasPermission('k8s.manage'); gates the node action column (routes re-check). */
  canManage?: boolean
  /** Per-node background drain state, keyed by node name (row spinner/indicators). */
  drainStates?: Record<string, DrainRowState>
  /** The node an upgrade is working on: its icon turns. */
  upgradingNode?: string | null
  /** Cordon/uncordon a node (confirmed by the container). */
  onCordonToggle?: (item: ResourceListItem) => void
  /** Open the drain confirm dialog for this node. */
  onDrain?: (item: ResourceListItem) => void
  /** Workers that can be removed from the cluster (deployed by ProxCenter). */
  removableNodes?: Set<string>
  /** Open the removal dialog of a worker. */
  onRemoveNode?: (item: ResourceListItem) => void
  /** Open the dialog of a workload action (restart, scale, rollback, pod delete). */
  onWorkloadAction?: (action: WorkloadAction, item: ResourceListItem) => void
  /** Open a pod's terminal or files (k8s.exec, checked by the container). */
  onPodAccess?: (mode: PodAccessMode, item: ResourceListItem) => void
  /** The shells of the pods' containers: the terminal and the files are greyed where none can open. */
  podShells?: PodShells
}

const POD_ACCESS_ICON: Record<PodAccessMode, string> = { terminal: 'ri-terminal-box-line', files: 'ri-folder-open-line' }

/**
 * Whether a click landed in a row's action (marked data-row-action): a disabled
 * button lets its click through to the wrapper its tooltip needs, which must not
 * open the row.
 */
function fromRowAction(target: EventTarget): boolean {
  return target instanceof Element && target.closest('[data-row-action]') !== null
}

/** Terminal and files buttons of a running pod. */
function PodAccessButtons({ item, onPodAccess, shells }: { item: ResourceListItem; onPodAccess: (mode: PodAccessMode, item: ResourceListItem) => void; shells?: PodShells }) {
  const t = useTranslations('kubernetes.podAccess')
  const slotProps = useTooltipSlotProps()
  if (!podIsRunning(item)) return null
  return (
    <>
      {(['terminal', 'files'] as const).map(mode => {
        const usable = podCanOpen(mode, item, shells)
        return (
          <Tooltip key={mode} title={usable ? t(`${mode}.action`) : t('noShell')} arrow slotProps={slotProps}>
            <span data-row-action>
              <IconButton size="small" aria-label={t(`${mode}.action`)} disabled={!usable} onClick={(e) => { e.stopPropagation(); onPodAccess(mode, item) }}>
                <i className={POD_ACCESS_ICON[mode]} style={{ fontSize: 16 }} />
              </IconButton>
            </span>
          </Tooltip>
        )
      })}
    </>
  )
}

/** Per-row action buttons of a workload or pod. */
function WorkloadActionsCell({ item, actions, onAction }: {
  item: ResourceListItem
  actions: WorkloadAction[]
  onAction: (action: WorkloadAction, item: ResourceListItem) => void
}) {
  const t = useTranslations('kubernetes.workload.action')
  const slotProps = useTooltipSlotProps()
  return (
    <Box sx={{ display: 'flex', gap: 0.25, justifyContent: 'flex-end' }}>
      {actions.map(action => (
        <Tooltip key={action} title={t(action)} arrow slotProps={slotProps}>
          <IconButton
            size="small"
            color={action === 'delete' ? 'error' : 'default'}
            aria-label={t(action)}
            onClick={(e) => { e.stopPropagation(); onAction(action, item) }}
          >
            <i className={WORKLOAD_ACTION_ICONS[action]} style={{ fontSize: 16 }} />
          </IconButton>
        </Tooltip>
      ))}
    </Box>
  )
}

/** Cordon / drained / drain-progress indicators shown next to a node's name. */
function NodeStatusIcons({ item, drainState }: { item: ResourceListItem; drainState?: DrainRowState }) {
  const t = useTranslations('kubernetes.node.ops')
  const slotProps = useTooltipSlotProps()
  const cordoned = item.summary?.['unschedulable'] === 'true'
  // A finished drain (this session) is the reliable signal; pods===0 is only a
  // fallback for nodes drained outside this session (DaemonSet/mirror pods keep
  // the total count above 0 on most real nodes, so it rarely triggers).
  const drained = drainState?.phase === 'done' || (cordoned && item.summary?.['pods'] === '0')

  if (drainState?.phase === 'draining') {
    return (
      <Tooltip title={t('draining', { count: drainState.result?.remaining.length ?? 0 })} arrow slotProps={slotProps}>
        <K8sSpinner size={14} sx={{ ml: 0.25 }} />
      </Tooltip>
    )
  }

  const r = drainState?.result
  const stopped = drainState?.phase === 'stopped' || drainState?.phase === 'error'
  const failureReason = r?.evictionFailureReason ? ` (${r.evictionFailureReason})` : ''
  const stoppedReason = drainState?.phase === 'error'
    ? (drainState.error ?? '')
    : [
        r?.blockedByPdb.length ? t('blockedByPdb', { pods: podListPreview(r.blockedByPdb) }) : '',
        r?.evictionFailures.length ? `${t('evictionFailed', { pods: podListPreview(r.evictionFailures) })}${failureReason}` : '',
        r && [...r.refusedEmptyDir, ...r.refusedUnmanaged].length ? t('refusedHint') : '',
        r?.remaining.length ? t('draining', { count: r.remaining.length }) : '',
      ].filter(Boolean).join(' · ')

  return (
    <>
      {cordoned && (
        <Tooltip title={t('scheduling.disabled')} arrow slotProps={slotProps}>
          <Box component="i" className={NODE_OP_ICONS.cordon} sx={{ fontSize: 14, color: 'warning.main' }} />
        </Tooltip>
      )}
      {drained && (
        <Tooltip title={t('drained')} arrow slotProps={slotProps}>
          <Box component="i" className={NODE_OP_ICONS.drain} sx={{ fontSize: 14, color: 'success.main' }} />
        </Tooltip>
      )}
      {stopped && (
        <Tooltip title={stoppedReason} arrow slotProps={slotProps}>
          <Box
            component="i"
            className="ri-error-warning-line"
            sx={{ fontSize: 14, color: drainState?.phase === 'error' ? 'error.main' : 'warning.main' }}
          />
        </Tooltip>
      )}
    </>
  )
}

/** Per-row cordon/drain/maintenance icon buttons for the Nodes table. */
function NodeActionsCell({
  item, drainState, onCordonToggle, onDrain, onRemove,
}: {
  item: ResourceListItem
  drainState?: DrainRowState
  onCordonToggle: (item: ResourceListItem) => void
  onDrain: (item: ResourceListItem) => void
  /** Set for a worker that can be removed from the cluster. */
  onRemove?: (item: ResourceListItem) => void
}) {
  const tWorkers = useTranslations('kubernetes.workers')
  const t = useTranslations('kubernetes.node.ops')
  const slotProps = useTooltipSlotProps()
  const cordoned = item.summary?.['unschedulable'] === 'true'
  // Disable drain while one is already running for this node.
  const draining = drainState?.phase === 'draining'
  return (
    <Box sx={{ display: 'flex', gap: 0.25, justifyContent: 'flex-end' }}>
      <Tooltip title={cordoned ? t('uncordon') : t('cordon')} arrow slotProps={slotProps}>
        <IconButton
          size="small"
          aria-label={cordoned ? t('uncordon') : t('cordon')}
          onClick={(e) => { e.stopPropagation(); onCordonToggle(item) }}
        >
          <i className={cordoned ? NODE_OP_ICONS.uncordon : NODE_OP_ICONS.cordon} style={{ fontSize: 16 }} />
        </IconButton>
      </Tooltip>
        <Tooltip title={t('drain')} arrow slotProps={slotProps}>
          <span data-row-action>
            <IconButton
              size="small"
              color="warning"
              disabled={draining}
              aria-label={t('drain')}
              onClick={(e) => { e.stopPropagation(); onDrain(item) }}
            >
              <i className={NODE_OP_ICONS.drain} style={{ fontSize: 16 }} />
            </IconButton>
          </span>
        </Tooltip>
        {onRemove && (
          <Tooltip title={tWorkers('removeAction')} arrow slotProps={slotProps}>
            <span data-row-action>
              <IconButton
                size="small"
                color="error"
                disabled={draining}
                aria-label={tWorkers('removeAction')}
                onClick={(e) => { e.stopPropagation(); onRemove(item) }}
              >
                <i className="ri-delete-bin-line" style={{ fontSize: 16 }} />
              </IconButton>
            </span>
          </Tooltip>
        )}
    </Box>
  )
}

export function ResourceTable({ kind, items, onRowClick, canManage, drainStates, upgradingNode, onCordonToggle, onDrain, removableNodes, onRemoveNode, onWorkloadAction, onPodAccess, podShells }: ResourceTableProps) {
  const t = useTranslations('kubernetes.explorer')
  const tUpgrade = useTranslations('kubernetes.upgrade')
  const tooltipSlotProps = useTooltipSlotProps()
  const pager = usePaginationLabels()
  const tCommon = useTranslations('common')
  const [page, setPage] = useState(0)
  const [rowsPerPage, setRowsPerPage] = useState(PAGE_SIZES[0])
  const [sortCol, setSortCol] = useState<ColumnDef>(
    () => kind.columns.find(c => c.key === kind.defaultSort?.key) ?? kind.columns[0],
  )
  const [dir, setDir] = useState<'asc' | 'desc'>(kind.defaultSort?.dir ?? 'asc')
  const [q, setQ] = useState('')

  // Node day-2 action column: only for nodes, only with k8s.manage, and only
  // when the container wired the handlers.
  const showNodeActions = kind.apiKind === 'node' && !!canManage && !!onCordonToggle && !!onDrain
  const workloadActions = canManage && onWorkloadAction ? actionsFor(kind.apiKind) : []
  const podAccess = kind.apiKind === 'pod' ? onPodAccess : undefined
  const showActions = showNodeActions || workloadActions.length > 0 || !!podAccess

  const rows = useMemo(() => {
    const filtered = q
      ? items.filter(i => i.name.toLowerCase().includes(q.toLowerCase()))
      : items
    return sortItems(filtered, sortCol, dir)
  }, [items, q, sortCol, dir])
  // A list that shrank (refresh, filter) keeps the last page that still exists.
  const lastPage = Math.max(0, Math.ceil(rows.length / rowsPerPage) - 1)
  const currentPage = Math.min(page, lastPage)
  const pageRows = rows.slice(currentPage * rowsPerPage, (currentPage + 1) * rowsPerPage)

  const onSort = (col: ColumnDef) => {
    if (col.key === sortCol.key) {
      setDir(d => (d === 'asc' ? 'desc' : 'asc'))
    } else {
      setSortCol(col)
      setDir('asc')
    }
  }

  // A worker being added, not listed by Kubernetes yet: a loader, its name,
  // its address and role, the rest empty until its own row takes over.
  const renderWaitingCell = (item: ResourceListItem, col: ColumnDef, ci: number) => {
    if (ci === 0) {
      return (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
          <K8sSpinner size={16} label={t('nodeJoining')} data-testid="node-joining" />
          <span>{item.name}</span>
        </Box>
      )
    }
    if (col.key === 'ready') return <Box component="span" sx={{ color: 'text.secondary' }}>{t('nodeJoining')}</Box>
    if (col.type === 'progress') return <ProgressCell value="" thresholds={col.thresholds} />
    if (col.type === 'age' || col.type === 'bytes') return ''
    return cellValue(item, col)
  }

  const renderCell = (item: ResourceListItem, col: ColumnDef, ci: number) => {
    if (item.pending) return renderWaitingCell(item, col, ci)
    if (ci === 0) {
      return (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
          {kind.apiKind === 'node' && item.name === upgradingNode
            ? (
              <Tooltip title={tUpgrade('nodeUpgrading')} slotProps={tooltipSlotProps}>
                <K8sSpinner size={16} label={tUpgrade('nodeUpgrading')} data-testid='node-upgrading' />
              </Tooltip>
            )
            : <KindIcon icon={kind.icon} iconImg={kind.iconImg} size={16} sx={{ color: 'text.secondary' }} />}
          <span>{cellValue(item, col)}</span>
          {kind.apiKind === 'node' && (
            <NodeStatusIcons item={item} drainState={drainStateOf(drainStates, item)} />
          )}
        </Box>
      )
    }
    // A yes/no flag, or a gauge with nothing to measure ("none"), reads in the user's language;
    // other values are the API's own words.
    if ((col.type === 'badge' || col.type === 'progress') && t.has(`value.${cellValue(item, col)}`)) {
      return <Box component="span" sx={{ opacity: col.type === 'progress' ? 0.6 : 1 }}>{t(`value.${cellValue(item, col)}`)}</Box>
    }
    if (kind.apiKind === 'namespace' && item.summary?.[`${col.key}Text`]) {
      return <QuotaUseCell value={cellValue(item, col)} text={quotaUseText(col.key, item.summary[`${col.key}Text`])} thresholds={col.thresholds} />
    }
    if (col.type === 'progress') return <ProgressCell value={cellValue(item, col)} thresholds={col.thresholds} />
    if (col.type === 'bytes') return formatGiB(cellValue(item, col))
    if (col.type === 'age') return <span title={cellValue(item, col)}>{relativeAge(cellValue(item, col))}</span>

    return cellValue(item, col)
  }

  const renderActions = (item: ResourceListItem) => (showNodeActions
    ? <NodeActionsCell item={item} drainState={drainStateOf(drainStates, item)} onCordonToggle={onCordonToggle!} onDrain={onDrain!} onRemove={removableNodes?.has(item.name) ? onRemoveNode : undefined} />
    : (
      <Box sx={{ display: 'flex', gap: 0.25, justifyContent: 'flex-end' }}>
        {podAccess && <PodAccessButtons item={item} onPodAccess={podAccess} shells={podShells} />}
        {workloadActions.length > 0 && <WorkloadActionsCell item={item} actions={workloadActions} onAction={onWorkloadAction!} />}
      </Box>
    ))

  return (
    <Box>
      <TextField
        size="small"
        placeholder={t('search')}
        value={q}
        onChange={e => { setQ(e.target.value); setPage(0) }}
        sx={{ mb: 1 }}
      />
      {/* One line per row: a long name scrolls the table sideways instead of
          wrapping on four lines. Only the event message may wrap. */}
      <Box sx={{ overflowX: 'auto' }}>
      <Table size="small">
        <TableHead>
          <TableRow>
            {kind.columns.map(col => (
              <TableCell key={col.key} sx={{ whiteSpace: 'nowrap' }}>
                <TableSortLabel
                  active={sortCol.key === col.key}
                  direction={sortCol.key === col.key ? dir : 'asc'}
                  onClick={() => onSort(col)}
                >
                  {col.title ?? t(`col.${col.header}`)}
                </TableSortLabel>
              </TableCell>
            ))}
            {showActions && (
              <TableCell align="right" sx={{ whiteSpace: 'nowrap' }}>{t('col.actions')}</TableCell>
            )}
          </TableRow>
        </TableHead>
        <TableBody>
          {pageRows.map(item => (
            <TableRow
              key={item.uid}
              hover={!item.pending}
              sx={{ cursor: item.pending ? 'default' : 'pointer' }}
              onClick={item.pending ? undefined : e => { if (!fromRowAction(e.target)) onRowClick(item) }}
            >
              {kind.columns.map((col, ci) => (
                <TableCell key={col.key} sx={col.key === 'message' ? { minWidth: 320 } : { whiteSpace: 'nowrap' }}>
                  {renderCell(item, col, ci)}
                </TableCell>
              ))}
              {showActions && (
                <TableCell align="right" sx={{ py: 0 }}>
                  {!item.pending && renderActions(item)}
                </TableCell>
              )}
            </TableRow>
          ))}
        </TableBody>
      </Table>
      </Box>
      {rows.length > PAGE_SIZES[0] && (
        <TablePagination
            {...pager}
          component="div"
          count={rows.length}
          page={currentPage}
          onPageChange={(_e, p) => setPage(p)}
          rowsPerPage={rowsPerPage}
          onRowsPerPageChange={e => { setRowsPerPage(Number(e.target.value)); setPage(0) }}
          rowsPerPageOptions={PAGE_SIZES}
          labelRowsPerPage={tCommon('rowsPerPage')}
          sx={{ borderTop: '1px solid', borderColor: 'divider' }}
        />
      )}
    </Box>
  )
}
