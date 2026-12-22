'use client'
import { useCallback, useEffect, useRef, useState, Fragment, type ReactNode } from 'react'
import {
  Drawer, Tabs, Tab, Box, Typography, Alert, Chip, IconButton, Collapse, useTheme,
  Button, Tooltip, } from '@mui/material'
import { useTranslations } from 'next-intl'
import { panelMessage } from '@/lib/k8s/panelState'
import { phaseColor, kindColor } from '@/lib/k8s/k8sTopologyColors'
import { podListPreview } from '@/lib/k8s/nodeDrain'
import { postNodeOp, NODE_OP_ICONS, type DrainRowState } from '@/lib/k8s/nodeOpsClient'
import type { KindDef } from '@/lib/k8s/resourceKinds'
import type { ContainerInfo, DetailTable, ResourceDetail, K8sResourceKind, OwnerRef, ResourceListItem, GetResourceResult, EventsResult } from '@/lib/k8s/types'
import { actionsFor, WORKLOAD_ACTION_ICONS, type WorkloadAction } from '@/lib/k8s/workloadActions'
import { containerIssue, podHeadline } from '@/lib/k8s/drawerStatus'
import { ContainerCard } from './drawer/ContainerCard'
import { CopyButton } from './drawer/CopyButton'
import { RelatedPodsList } from './drawer/RelatedPodsList'
import { PodLogsPanel } from './PodLogsPanel'
import { KindIcon } from './KindIcon'
import { CompareDialog } from './CompareDialog'
import { podCanOpen, podIsRunning, type PodAccessMode, type PodShells } from './podAccess/podAccessUi'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { SIDE_PANEL_ACTIONS, sidePanelSlots } from './sidePanel'
import { QuotaBars } from './drawer/QuotaBars'
import { DrawerSection } from './drawer/DrawerSection'
import { NamespacePanel } from './namespaces/NamespacePanel'
import { YamlApplyDialog } from './yaml/YamlApplyDialog'
import { SubjectList } from './drawer/SubjectList'
import { MetricsTab } from './metrics/MetricsTab'
import type { WorkloadKind } from '@/lib/k8s/metrics/promql'
import { forwardablePorts, isForwardableTarget, isForwardKind } from '@/lib/k8s/portForward'
import { PortForwardDialog } from './portForward/PortForwardDialog'

/**
 * Port-forward, offered on a pod and on a Service: the cluster's name (the
 * kubeconfig file the command names), whether its kubectl relay is on (the
 * action is greyed, and says why, when it is off), and how to open the
 * kubectl access where the kubeconfig is issued.
 */
export interface PortForwardOffer {
  clusterName: string
  relayEnabled: boolean
  onOpenUserAccess: () => void
}

/** Kinds whose CPU and memory the Metrics tab can draw. */
const METRIC_KINDS = new Set(['pod', 'deployment', 'statefulset', 'daemonset', 'job', 'cronjob'])

const OK = '#4caf50'
const BAD = '#f44336'
const WARN = '#ff9800'

function httpErrorCode(status: number): 'forbidden' | 'not_found' | 'unreachable' {
  if (status === 403) return 'forbidden'
  if (status === 404) return 'not_found'

  return 'unreachable'
}


/** Collapsible section with a chevron + optional icon + count, radar-style. */
/** Values worth copying (a node to SSH to, an IP to reach). */
const COPYABLE = new Set(['Node', 'Pod IP', 'Host IP', 'Cluster IP', 'External IPs', 'Internal IP'])

/** The kinds the explorer opens: an owner of one of them opens in the drawer. */
const OPENABLE_OWNERS: Record<string, K8sResourceKind> = {
  Deployment: 'deployment', StatefulSet: 'statefulset', DaemonSet: 'daemonset', Job: 'job', CronJob: 'cronjob', Node: 'node',
}

/** The role a binding grants, opened in the drawer when the explorer allows it. */
function RoleLink({ roleRef, onOpen }: { roleRef: NonNullable<ResourceDetail['roleRef']>; onOpen?: () => void }) {
  const label = `${roleRef.kind}/${roleRef.name}`
  if (!onOpen) return <Typography variant="body2" sx={{ fontSize: '0.8rem' }}>{label}</Typography>
  return (
    <Button size="small" onClick={onOpen} startIcon={<i className="ri-shield-user-line" />} sx={{ textTransform: 'none', justifyContent: 'flex-start' }}>
      {label}
    </Button>
  )
}

/** A detail section's table; rows keyed by their content (tables carry no ids). */
function DetailTableView({ table, truncatedLabel }: { table: DetailTable; truncatedLabel: string }) {
  return (
    <Box sx={{ overflowX: 'auto' }}>
      <Box component="table" sx={{ borderCollapse: 'collapse', width: '100%', fontSize: '0.78rem' }}>
        <Box component="thead">
          <Box component="tr">
            {table.columns.map((c) => (
              <Box component="th" key={c} sx={{ textAlign: 'left', opacity: 0.6, fontWeight: 600, p: 0.5, borderBottom: '1px solid', borderColor: 'divider' }}>{c}</Box>
            ))}
          </Box>
        </Box>
        <Box component="tbody">
          {table.rows.map((r) => (
            <Box component="tr" key={r.join('\u0001')}>
              {r.map((cell, ci) => (
                <Box component="td" key={table.columns[ci] ?? cell} sx={{ p: 0.5, borderBottom: '1px solid', borderColor: 'divider' }}>{cell}</Box>
              ))}
            </Box>
          ))}
        </Box>
      </Box>
      {table.truncated && <Box sx={{ fontSize: '0.72rem', opacity: 0.6, mt: 0.5 }}>{truncatedLabel}</Box>}
    </Box>
  )
}

/** The owners of a resource; one the explorer can open is a link. */
function OwnersList({ owners, onOpen }: { owners: OwnerRef[]; onOpen?: (kind: K8sResourceKind, owner: OwnerRef) => void }) {
  const t = useTranslations('kubernetes.explorer.drawer')
  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: 'auto 1fr', columnGap: 2, rowGap: 0.3 }}>
      {owners.map((o) => {
        const target = OPENABLE_OWNERS[o.kind]
        return (
          <Fragment key={`${o.kind}/${o.name}`}>
            <Box sx={{ fontSize: '0.8rem', opacity: 0.65 }}>{o.kind}</Box>
            {target && onOpen ? (
              <Box
                component="button"
                type="button"
                aria-label={t('open', { kind: o.kind, name: o.name })}
                onClick={() => onOpen(target, o)}
                sx={{
                  all: 'unset', fontSize: '0.8rem', cursor: 'pointer', textDecoration: 'underline dotted', textUnderlineOffset: 3, borderRadius: 0.5,
                  '&:hover': { textDecoration: 'underline', color: 'primary.main' },
                  '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: 2 },
                }}
              >
                {o.name}
              </Box>
            ) : (
              <Box sx={{ fontSize: '0.8rem', wordBreak: 'break-word' }}>{o.name}</Box>
            )}
          </Fragment>
        )
      })}
    </Box>
  )
}

/** The headline chip of the drawer: the pod's blocking reason, the node's readiness, a workload's ready count. */
function statusChipOf(apiKind: string, summary: Record<string, string>, containers: ContainerInfo[], neutral: string): { label: string; color: string } | null {
  if (apiKind === 'pod' && summary.phase) {
    const head = podHeadline(summary.phase, containers, summary.reason || undefined)
    return { label: head.label, color: { ok: OK, warn: WARN, bad: BAD }[head.tone] }
  }
  if (apiKind === 'node') return summary.ready === 'True' ? { label: 'Ready', color: OK } : { label: 'Not Ready', color: BAD }
  if (summary.ready) return { label: summary.ready, color: neutral }
  if (summary.phase) return { label: summary.phase, color: phaseColor(summary.phase) }
  return null
}

function KVGrid({ entries }: { entries: Array<[string, string]> }) {
  return (
    <Box sx={{ display: 'grid', gridTemplateColumns: 'auto 1fr', columnGap: 2, rowGap: 0.3 }}>
      {entries.map(([k, v]) => (
        <Fragment key={k}>
          <Box sx={{ fontSize: '0.8rem', opacity: 0.65 }}>{k}</Box>
          <Box sx={{ fontSize: '0.8rem', wordBreak: 'break-word', display: 'flex', alignItems: 'center', gap: 0.25 }}>
            {v}
            {COPYABLE.has(k) && v && <CopyButton value={v} />}
          </Box>
        </Fragment>
      ))}
    </Box>
  )
}

/** Compact background-drain status for the node drawer (mirrors the table state). */
function NodeDrainStatus({ state }: { state: DrainRowState }) {
  const t = useTranslations('kubernetes.node.ops')
  const r = state.result

  if (state.phase === 'draining') {
    return (
      <Box sx={{ mt: 1 }}>
        <K8sSpinner size={20} sx={{ mb: 0.75 }} />
        <Typography variant="body2">{t('draining', { count: r ? r.remaining.length : 0 })}</Typography>
        {r && r.blockedByPdb.length > 0 && (
          <Typography variant="body2" sx={{ color: WARN, mt: 0.5, wordBreak: 'break-word' }}>
            {t('blockedByPdb', { pods: podListPreview(r.blockedByPdb) })}
          </Typography>
        )}
        {r && r.evictionFailures.length > 0 && (
          <Typography variant="body2" sx={{ color: BAD, mt: 0.5, wordBreak: 'break-word' }}>
            {t('evictionFailed', { pods: podListPreview(r.evictionFailures) })}
            {r.evictionFailureReason ? ` (${r.evictionFailureReason})` : ''}
          </Typography>
        )}
      </Box>
    )
  }
  if (state.phase === 'done') return <Alert severity="success" sx={{ mt: 1 }}>{t('drained')}</Alert>
  if (state.phase === 'error') return <Alert severity="error" sx={{ mt: 1 }}>{state.error}</Alert>

  // stopped: could not fully drain - surface why.
  const refused = r ? [...r.refusedEmptyDir, ...r.refusedUnmanaged] : []
  return (
    <Box sx={{ mt: 1 }}>
      {r && r.blockedByPdb.length > 0 && (
        <Alert severity="warning" sx={{ mb: 1 }}>{t('blockedByPdb', { pods: podListPreview(r.blockedByPdb) })}</Alert>
      )}
      {r && r.evictionFailures.length > 0 && (
        <Alert severity="error" sx={{ mb: 1 }}>
          {t('evictionFailed', { pods: podListPreview(r.evictionFailures) })}
          {r.evictionFailureReason && (
            <Typography variant="caption" sx={{ display: 'block', mt: 0.5, wordBreak: 'break-word' }}>
              {r.evictionFailureReason}
            </Typography>
          )}
        </Alert>
      )}
      {refused.length > 0 && (
        <Alert severity="warning" sx={{ mb: 1 }}>
          {t('refusedHint')}
          <Typography variant="caption" sx={{ display: 'block', mt: 0.5, wordBreak: 'break-word' }}>
            {podListPreview(refused)}
          </Typography>
        </Alert>
      )}
      {r && r.remaining.length > 0 && (
        <Typography variant="body2">{t('draining', { count: r.remaining.length })}</Typography>
      )}
    </Box>
  )
}

/**
 * Node day-2 action buttons for the drawer: cordon/uncordon (inline), and drain
 * / enter-maintenance which open the shared confirm dialog (the drain itself
 * runs in the background, progress shown in the Nodes table + below). Rendered
 * only for kind=node and k8s.manage; the API routes enforce the permission.
 */
function NodeOpsPanel({
  clusterId, nodeName, unschedulable, drainState, onUnschedulable, onMutated, onOpenDrainDialog,
}: {
  clusterId: string
  nodeName: string
  unschedulable: boolean
  /** Background drain progress for this node (from the explorer). */
  drainState?: DrainRowState
  onUnschedulable: (next: boolean) => void
  onMutated: () => void
  /** Open the shared drain confirm dialog for this node. */
  onOpenDrainDialog: () => void
}) {
  const t = useTranslations('kubernetes.node.ops')
  const [busy, setBusy] = useState(false)
  const [opError, setOpError] = useState<string | null>(null)
  // False once this panel instance is gone (node switch / drawer close); guards
  // a cordon response from applying to whatever node is shown next.
  const aliveRef = useRef(true)
  useEffect(() => {
    aliveRef.current = true
    return () => { aliveRef.current = false }
  }, [])

  async function setCordon(next: boolean) {
    setBusy(true)
    setOpError(null)
    try {
      const data = await postNodeOp(clusterId, nodeName, 'cordon', { unschedulable: next })
      if (!aliveRef.current) return // node changed while the request was in flight
      onUnschedulable(data?.unschedulable === true)
      onMutated()
    } catch (err) {
      setOpError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const draining = drainState?.phase === 'draining'

  return (
    <>
      <Box data-actions sx={{ ...SIDE_PANEL_ACTIONS, mt: 1 }}>
        <Button
          size="small" variant="outlined" disabled={busy} onClick={() => setCordon(!unschedulable)}
          startIcon={<i className={unschedulable ? NODE_OP_ICONS.uncordon : NODE_OP_ICONS.cordon} />}
        >
          {unschedulable ? t('uncordon') : t('cordon')}
        </Button>
        <Button
          size="small" variant="outlined" color="warning" disabled={busy || draining} onClick={() => onOpenDrainDialog()}
          startIcon={<i className={NODE_OP_ICONS.drain} />}
        >
          {t('drain')}
        </Button>
      </Box>
      {opError && <Alert severity="error" sx={{ mt: 1 }}>{opError}</Alert>}
      {drainState && <NodeDrainStatus state={drainState} />}
    </>
  )
}

export function ResourceDrawer({
  clusterId,
  kind,
  item,
  canManage,
  drainState,
  onNodeMutated,
  onOpenDrainDialog,
  onClose,
  onYamlOpenChange,
  compareCandidates,
  onPodAccess,
  podShells,
  onWorkloadAction,
  onOpenRelated,
  onOpenAccess,
  onOpenHelm,
  onOpenView,
  onNamespaceChanged,
  onNamespaceDeleted,
  canDeleteNamespace,
  portForward,
  canApply,
  onEditForm,
}: {
  clusterId: string
  kind: KindDef
  item: ResourceListItem | null
  /** hasPermission('k8s.manage') from the explorer; cosmetic gate (routes re-check). */
  canManage?: boolean
  /**
   * Whether the YAML and the deployment form may be applied here, when it
   * differs from canManage: a project member applies as itself in the
   * cluster, and only reads while the cluster's relay is off or its role
   * there does not write. The buttons then show greyed, with the reason.
   */
  canApply?: boolean
  /** Opens the deployment form on this Deployment (the explorer renders it). */
  onEditForm?: (item: ResourceListItem) => void
  /** Deleting the namespace shown, when it differs from canManage (a project owner's). */
  canDeleteNamespace?: boolean
  /** Background drain progress for the selected node (from the explorer). */
  drainState?: DrainRowState
  onNodeMutated?: () => void
  /** Open the shared drain confirm dialog for the selected node. */
  onOpenDrainDialog?: () => void
  onClose: () => void
  onYamlOpenChange?: (open: boolean) => void
  /** Resources of the same kind the YAML can be compared with (the current list). */
  compareCandidates?: ResourceListItem[]
  /** Open the pod's terminal or files (k8s.exec). */
  onPodAccess?: (mode: PodAccessMode, item: ResourceListItem) => void
  /** The shells of the pods' containers: the terminal and the files are greyed where none can open. */
  podShells?: PodShells
  /** Restart, scale, roll back or delete this resource (k8s.manage; the explorer opens the dialog). */
  onWorkloadAction?: (action: WorkloadAction, item: ResourceListItem) => void
  /** Open a related resource (an owner, a pod of this workload) in the drawer. */
  onOpenRelated?: (kind: K8sResourceKind, item: ResourceListItem) => void
  /** Open the rights of a subject in the explorer's access view. */
  onOpenAccess?: (subjectKey: string) => void
  /** Open the cluster's Helm view (the Metrics tab offers it when no Prometheus was found). */
  onOpenHelm?: () => void
  /** Open a view of the explorer filtered on a namespace (a namespace's content counts). */
  onOpenView?: (view: string, namespace: string) => void
  /** A namespace was changed or deleted from its drawer. */
  onNamespaceChanged?: () => void
  onNamespaceDeleted?: () => void
  /** Offers the port-forward command of a pod's or a Service's port (absent: not offered). */
  portForward?: PortForwardOffer
}) {
  const t = useTranslations('kubernetes.explorer')
  const tOps = useTranslations('kubernetes.node.ops')
  const tPod = useTranslations('kubernetes.podAccess')
  const tDrawer = useTranslations('kubernetes.explorer.drawer')
  const tWorkload = useTranslations('kubernetes.workload')
  const tMetrics = useTranslations('kubernetes.metrics')
  const tPort = useTranslations('kubernetes.portAccess')
  const theme = useTheme()
  const [tab, setTab] = useState(0)
  const [compareOpen, setCompareOpen] = useState(false)
  const [yamlEditOpen, setYamlEditOpen] = useState(false)
  const [portForwardOpen, setPortForwardOpen] = useState(false)
  const [detail, setDetail] = useState<GetResourceResult | null>(null)
  const [events, setEvents] = useState<EventsResult | null>(null)
  // Bumped after a node op so the detail refetches without resetting the tab.
  const [opTick, setOpTick] = useState(0)
  // Scheduling state (cordoned or not). Seeded from the list row, then kept
  // current from cordon/drain responses; the list row itself only updates on
  // the next poll.
  const [unsched, setUnsched] = useState(false)

  useEffect(() => {
    setTab(0)
    setPortForwardOpen(false)
    setUnsched(item?.summary?.['unschedulable'] === 'true')
  }, [item])

  // A background drain cordons the node first; keep the drawer's scheduling chip
  // and buttons in sync while it runs (the click-time `item` snapshot is stale).
  useEffect(() => {
    if (drainState?.result?.cordoned) setUnsched(true)
  }, [drainState])

  // A node opened from a link has no list row: its scheduling state comes with its detail.
  const detailUnsched = detail?.detail?.summary?.['unschedulable']
  useEffect(() => {
    if (detailUnsched) setUnsched(detailUnsched === 'true')
  }, [detailUnsched])

  const handleNodeMutated = useCallback(() => {
    setOpTick((n) => n + 1)
    onNodeMutated?.()
  }, [onNodeMutated])

  // The resource the shown detail belongs to: a refresh keeps it on screen until the new one arrives.
  const shownKey = useRef('')
  useEffect(() => {
    if (!item) return
    const key = `${kind.apiKind}/${item.namespace ?? ''}/${item.name}`
    if (shownKey.current !== key) {
      setDetail(null)
      setEvents(null)
      shownKey.current = key
    }
    // A response for a resource no longer shown (a quick click elsewhere) is dropped.
    let current = true

    const qs = new URLSearchParams({ kind: kind.apiKind, name: item.name })
    if (item.namespace) qs.set('namespace', item.namespace)
    fetch(`/api/v1/k8s/clusters/${clusterId}/resources?${qs.toString()}`)
      .then(async res => {
        const value: GetResourceResult = res.ok ? await res.json() : { detail: null, errorCode: httpErrorCode(res.status) }
        if (current) setDetail(value)
      })
      .catch(() => { if (current) setDetail({ detail: null, errorCode: 'unreachable' }) })

    // Events of this object: by uid, by name when it was opened from a link that carries none.
    const eq = new URLSearchParams(item.uid ? { uid: item.uid } : { name: item.name })
    if (item.namespace) eq.set('namespace', item.namespace)
    fetch(`/api/v1/k8s/clusters/${clusterId}/events?${eq.toString()}`)
      .then(async res => {
        const value: EventsResult = res.ok ? await res.json() : { items: [], errorCode: httpErrorCode(res.status) }
        if (current) setEvents(value)
      })
      .catch(() => { if (current) setEvents({ items: [], errorCode: 'unreachable' }) })
    return () => { current = false }
  }, [item, kind.apiKind, clusterId, opTick])

  useEffect(() => {
    onYamlOpenChange?.(!!item && tab === 1)
  }, [item, tab, onYamlOpenChange])

  const isPod = kind.apiKind === 'pod'
  const metricsKind = METRIC_KINDS.has(kind.apiKind) ? (kind.apiKind as 'pod' | WorkloadKind) : null
  const metricsTab = isPod ? 4 : 3
  const detMsg = detail
    ? panelMessage({ status: detail.errorCode ? 'error' : 'ok', errorCode: detail.errorCode })
    : null

  const d = detail?.detail
  // Merge: node detail carries an empty summary, so the list-row values (ready,
  // roles, unschedulable) must survive; fresher detail values (pod phase) win.
  const summary: Record<string, string> = { ...item?.summary, ...d?.summary }
  const containers = d?.containers ?? []
  const accent = kindColor(kind.apiKind)

  // Node day-2 ops context (cordon/drain). Control-plane / last-node warnings
  // are computed by the explorer (it owns the node list) and shown in the shared
  // drain dialog it renders.
  const isNode = kind.apiKind === 'node'
  const showNodeOps = isNode && !!canManage && !!item && !!onOpenDrainDialog

  // Headline status chip
  const statusChip = statusChipOf(kind.apiKind, summary, containers, theme.palette.text.secondary)

  // Issues detected (pods): containers with an unready status
  const issues = isPod
    ? containers.map(containerIssue).filter((i) => i !== null).map((i) => {
      if (i.notReady) return tDrawer('issueNotReady', { name: i.name })
      if (i.message) return tDrawer('issueMessage', { name: i.name, reason: i.reason, message: i.message })
      if (i.exitCode !== undefined) return tDrawer('issueExit', { name: i.name, reason: i.reason, code: i.exitCode })
      return tDrawer('issue', { name: i.name, reason: i.reason })
    })
    : []
  const actions = canManage && onWorkloadAction ? actionsFor(kind.apiKind) : []
  // The TCP ports kubectl can forward: a running pod's, a Service's (whose names the command can carry).
  const forwardKind = isForwardKind(kind.apiKind) ? kind.apiKind : null
  const forwardPorts = portForward && item && isForwardableTarget(item.namespace, item.name) && (forwardKind === 'service' || (forwardKind === 'pod' && podIsRunning({ ...item, summary })))
    ? forwardablePorts(kind.apiKind, { containers, sections: d?.sections, summary })
    : []
  const mayApply = canApply ?? !!canManage
  const applyOff = mayApply ? '' : tDrawer('memberApplyOff')
  const editForm = canManage && kind.apiKind === 'deployment' && !!onEditForm
  const openRelated = (k: K8sResourceKind, name: string, namespace: string | undefined, uid = '', seed: Record<string, string> = {}) => {
    setTab(0)
    onOpenRelated?.(k, { kind: k, name, namespace: k === 'node' ? undefined : namespace, uid, createdAt: '', summary: seed })
  }

  return (
    <Drawer
      anchor="right"
      open={!!item}
      onClose={onClose}
      slotProps={sidePanelSlots(580)}
    >
      {item && (
        <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
          {/* Header: kind + status badges, close */}
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, mb: 0.75 }}>
            <Chip
              size="small"
              icon={<KindIcon icon={kind.icon} iconImg={kind.iconImg} size={13} sx={{ color: accent }} />}
              label={kind.apiKind.startsWith('cr:') ? kind.label : kind.apiKind}
              sx={{
                bgcolor: `${accent}22`, color: accent, fontWeight: 700, fontSize: '0.65rem',
                height: 22, textTransform: 'uppercase', letterSpacing: 0.3,
                '& .MuiChip-icon': { color: accent, ml: 0.75 },
              }}
            />
            {statusChip && (
              <Chip
                size="small"
                label={statusChip.label}
                sx={{ bgcolor: `${statusChip.color}22`, color: statusChip.color, fontWeight: 700, fontSize: '0.65rem', height: 22 }}
              />
            )}
            {showNodeOps && (
              <Chip
                size="small"
                label={unsched ? tOps('scheduling.disabled') : tOps('scheduling.ready')}
                sx={{
                  bgcolor: `${unsched ? WARN : OK}22`, color: unsched ? WARN : OK,
                  fontWeight: 700, fontSize: '0.65rem', height: 22,
                }}
              />
            )}
            <Box sx={{ flex: 1 }} />
            <IconButton size="small" onClick={() => setOpTick((n) => n + 1)} aria-label={tDrawer('refresh')} title={tDrawer('refresh')}>
              <i className="ri-refresh-line" style={{ fontSize: 17 }} />
            </IconButton>
            <IconButton size="small" onClick={onClose} aria-label="Close">
              <i className="ri-close-line" style={{ fontSize: 18 }} />
            </IconButton>
          </Box>

          {/* Name + copy */}
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.25 }}>
            <Typography variant="h6" sx={{ wordBreak: 'break-all', lineHeight: 1.3 }}>{item.name}</Typography>
            <CopyButton value={item.name} />
          </Box>
          {item.namespace && (
            <Typography variant="caption" sx={{ color: 'text.secondary' }}>{item.namespace}</Typography>
          )}

          {(isPod || actions.length > 0 || forwardPorts.length > 0) && (
            <Box data-actions sx={{ ...SIDE_PANEL_ACTIONS, mt: 1 }}>
              {isPod && onPodAccess && podIsRunning({ ...item, summary }) && (
                <>
                  {(['terminal', 'files'] as const).map(mode => {
                    const usable = podCanOpen(mode, { ...item, summary }, podShells)
                    return (
                      <Tooltip key={mode} title={usable ? '' : tPod('noShell')}>
                        <Box component="span" sx={{ flex: '1 1 0', minWidth: 'max-content', display: 'flex' }}>
                          <Button size="small" variant="outlined" color="inherit" fullWidth disabled={!usable} startIcon={<i className={mode === 'terminal' ? 'ri-terminal-box-line' : 'ri-folder-open-line'} />} onClick={() => onPodAccess(mode, item)}>
                            {tPod(`${mode}.action`)}
                          </Button>
                        </Box>
                      </Tooltip>
                    )
                  })}
                </>
              )}
              {isPod && (
                <Button size="small" variant="outlined" color="inherit" startIcon={<i className="ri-file-list-3-line" />} onClick={() => setTab(3)}>
                  {t('tab.logs')}
                </Button>
              )}
              {portForward && forwardPorts.length > 0 && (
                <Tooltip title={portForward.relayEnabled ? '' : tPort('relayOff')}>
                  <Box component="span" sx={{ flex: '1 1 0', minWidth: 'max-content', display: 'flex' }}>
                    <Button size="small" variant="outlined" color="inherit" fullWidth disabled={!portForward.relayEnabled} startIcon={<i className="ri-plug-line" />} onClick={() => setPortForwardOpen(true)}>
                      {tPort('action')}
                    </Button>
                  </Box>
                </Tooltip>
              )}
              {editForm && (
                <Tooltip title={applyOff}>
                  <Box component="span" sx={{ flex: '1 1 0', minWidth: 'max-content', display: 'flex' }}>
                    <Button size="small" variant="outlined" color="inherit" fullWidth disabled={!mayApply} startIcon={<i className="ri-edit-box-line" />} onClick={() => onEditForm!(item)}>
                      {tDrawer('editForm')}
                    </Button>
                  </Box>
                </Tooltip>
              )}
              {actions.map((a) => (
                <Button
                  key={a}
                  size="small"
                  variant="outlined"
                  color={a === 'delete' ? 'error' : 'inherit'}
                  startIcon={<i className={WORKLOAD_ACTION_ICONS[a]} />}
                  onClick={() => onWorkloadAction!(a, item)}
                >
                  {tWorkload(`action.${a}`)}
                </Button>
              ))}
            </Box>
          )}

          {showNodeOps && (
            <NodeOpsPanel
              key={item.name}
              clusterId={clusterId}
              nodeName={item.name}
              unschedulable={unsched}
              drainState={drainState}
              onUnschedulable={setUnsched}
              onMutated={handleNodeMutated}
              onOpenDrainDialog={onOpenDrainDialog!}
            />
          )}

          {portForwardOpen && portForward && forwardKind && item.namespace && forwardPorts.length > 0 && (
            <PortForwardDialog
              clusterId={clusterId}
              clusterName={portForward.clusterName}
              kind={forwardKind}
              namespace={item.namespace}
              name={item.name}
              ports={forwardPorts}
              onClose={() => setPortForwardOpen(false)}
              onOpenUserAccess={portForward.onOpenUserAccess}
            />
          )}

          <Tabs value={tab} onChange={(_, v) => setTab(v)} variant="scrollable" sx={{ mt: 1 }}>
            <Tab label={t('tab.summary')} />
            <Tab label={t('tab.yaml')} />
            <Tab label={t('tab.events')} />
            {isPod && <Tab label={t('tab.logs')} />}
            {metricsKind && <Tab label={tMetrics('tab')} />}
          </Tabs>

          {detMsg && (
            <Alert severity={detMsg.tone} sx={{ mt: 1 }}>
              {t(`msg.${detMsg.key}`)}
            </Alert>
          )}

          <Box
            sx={{
              flex: 1,
              minHeight: 0,
              mt: 1,
              display: 'flex',
              flexDirection: 'column',
              overflow: isPod && tab === 3 ? 'hidden' : 'auto',
            }}
          >
          {tab === 0 && d && (
            <Box>
              {kind.apiKind === 'namespace' && (
                <NamespacePanel
                  clusterId={clusterId} name={item.name} canManage={!!canManage} canDelete={canDeleteNamespace ?? !!canManage} refreshKey={opTick} onOpenView={onOpenView}
                  onChanged={() => { setOpTick((n) => n + 1); onNamespaceChanged?.() }}
                  onDeleted={() => onNamespaceDeleted?.()}
                />
              )}
              {/* Issues detected */}
              {issues.length > 0 && (
                <Alert severity="error" icon={<i className="ri-error-warning-line" />} sx={{ mb: 1 }}>
                  <Typography variant="caption" sx={{ fontWeight: 700, display: 'block', mb: 0.25 }}>
                    {t('detail.issues')}
                  </Typography>
                  {issues.map((iss) => (
                    <Typography key={iss} variant="caption" sx={{ display: 'block' }}>• {iss}</Typography>
                  ))}
                </Alert>
              )}

              {/* Containers (rich cards) */}
              {containers.length > 0 && (
                <DrawerSection title={t('section.containers')} icon="ri-box-3-line" count={containers.length}>
                  {containers.map((c) => <ContainerCard key={c.name} c={c} />)}
                </DrawerSection>
              )}

              {/* Enrichment sections (structured detail) */}
              {d.sections?.map((section) => (
                <DrawerSection key={section.title} title={t(`detail.section.${section.title}`)} count={section.table?.rows.length} defaultOpen={section.title !== 'conditions'}>
                  {section.rows && section.rows.length > 0 && (
                    <KVGrid entries={section.rows.filter((r) => r.value !== '').map((r) => [r.label, r.value])} />
                  )}
                  {section.table && <DetailTableView table={section.table} truncatedLabel={t('detail.truncated')} />}
                  {section.bars && section.bars.length > 0 && <QuotaBars bars={section.bars} />}
                </DrawerSection>
              ))}

              {d.roleRef && (
                <DrawerSection title={tDrawer('role')} icon="ri-shield-user-line">
                  <RoleLink roleRef={d.roleRef} onOpen={onOpenRelated ? () => openRelated(d.roleRef!.kind === 'Role' ? 'role' : 'clusterrole', d.roleRef!.name, d.roleRef!.namespace, '') : undefined} />
                </DrawerSection>
              )}

              {d.subjects && d.subjects.length > 0 && (
                <DrawerSection title={tDrawer('subjects')} icon="ri-user-line" count={d.ref.kind === 'serviceaccount' ? undefined : d.subjects.length}>
                  <SubjectList subjects={d.subjects} onOpenAccess={onOpenAccess} />
                </DrawerSection>
              )}

              {/* Owners */}
              {d.pods && d.pods.length > 0 && (
                <DrawerSection title={tDrawer('pods')} icon="ri-box-3-line" count={d.pods.length}>
                  <RelatedPodsList pods={d.pods} truncated={d.podsTruncated} onOpen={(p) => openRelated('pod', p.name, p.namespace, p.uid, { phase: p.phase, ready: p.ready, ...(p.reason ? { reason: p.reason } : {}) })} />
                </DrawerSection>
              )}

              {d.owners && d.owners.length > 0 && (
                <DrawerSection title={t('section.owners')} icon="ri-links-line" count={d.owners.length}>
                  <OwnersList owners={d.owners} onOpen={onOpenRelated ? (k, o) => openRelated(k, o.name, item.namespace, o.uid) : undefined} />
                </DrawerSection>
              )}

              {/* Labels */}
              {Object.keys(d.labels ?? {}).length > 0 && (
                <DrawerSection title={t('section.labels')} icon="ri-price-tag-3-line" count={Object.keys(d.labels).length} defaultOpen={false}>
                  <KVGrid entries={Object.entries(d.labels)} />
                </DrawerSection>
              )}

              {/* Annotations */}
              {Object.keys(d.annotations ?? {}).length > 0 && (
                <DrawerSection title={t('section.annotations')} icon="ri-sticky-note-line" count={Object.keys(d.annotations).length} defaultOpen={false}>
                  <KVGrid entries={Object.entries(d.annotations)} />
                </DrawerSection>
              )}
            </Box>
          )}

          {tab === 1 && (
            <>
              {item && ((compareCandidates?.length ?? 0) > 1 || (canManage && kind.apiKind !== 'event')) && (
                <Box sx={{ display: 'flex', justifyContent: 'flex-end', gap: 1, mt: 1 }}>
                  {canManage && kind.apiKind !== 'event' && (
                    <Tooltip title={applyOff}>
                      <span>
                        <Button size="small" variant="outlined" disabled={!mayApply} startIcon={<i className="ri-edit-line" />} onClick={() => setYamlEditOpen(true)}>
                          {tDrawer('editYaml')}
                        </Button>
                      </span>
                    </Tooltip>
                  )}
                  {(compareCandidates?.length ?? 0) > 1 && (
                    <Button size="small" variant="outlined" startIcon={<i className="ri-git-compare-line" />} onClick={() => setCompareOpen(true)}>
                      {t('compareWith')}
                    </Button>
                  )}
                </Box>
              )}
              <Box
                component="pre"
                sx={{ fontFamily: 'monospace', fontSize: '0.8rem', whiteSpace: 'pre-wrap', maxHeight: 480, overflow: 'auto', mt: 1 }}
              >
                {d?.yaml || ''}
              </Box>
              {compareOpen && item && (
                <CompareDialog clusterId={clusterId} kind={kind} base={item} candidates={compareCandidates ?? []} onClose={() => setCompareOpen(false)} />
              )}
              {yamlEditOpen && item && (
                <YamlApplyDialog
                  clusterId={clusterId}
                  edit={{ kind: kind.apiKind, namespace: item.namespace, name: item.name }}
                  onClose={() => setYamlEditOpen(false)}
                  onApplied={handleNodeMutated}
                />
              )}
            </>
          )}

          {tab === 2 && (
            <Box sx={{ mt: 1 }}>
              {(events?.items || []).length === 0 ? (
                <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('events.empty')}</Typography>
              ) : (
                (events?.items || []).map((e) => (
                  <Typography key={`${e.type}/${e.reason}/${e.firstSeen}/${e.message}`} variant="body2">
                    [{e.type}] {e.reason}: {e.message}
                  </Typography>
                ))
              )}
            </Box>
          )}

          {isPod && tab === 3 && item.namespace && (
            <PodLogsPanel
              key={opTick}
              clusterId={clusterId}
              namespace={item.namespace}
              pod={item.name}
              containers={containers}
            />
          )}

          {metricsKind && tab === metricsTab && item.namespace && (
            <MetricsTab clusterId={clusterId} kind={metricsKind} namespace={item.namespace} name={item.name} canManage={canManage} onOpenHelm={onOpenHelm} />
          )}
          </Box>
        </Box>
      )}
    </Drawer>
  )
}
