'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

import Alert from '@mui/material/Alert'
import Box from '@mui/material/Box'
import Button from '@mui/material/Button'
import CircularProgress from '@mui/material/CircularProgress'
import Dialog from '@mui/material/Dialog'
import DialogActions from '@mui/material/DialogActions'
import DialogContent from '@mui/material/DialogContent'
import DialogContentText from '@mui/material/DialogContentText'
import DialogTitle from '@mui/material/DialogTitle'
import LinearProgress from '@mui/material/LinearProgress'
import Snackbar from '@mui/material/Snackbar'
import Tab from '@mui/material/Tab'
import Tabs from '@mui/material/Tabs'
import Tooltip from '@mui/material/Tooltip'
import { useTranslations } from 'next-intl'

import { useRBAC } from '@/contexts/RBACContext'

import ClusterSdnZonesPanel from './ClusterSdnZonesPanel'
import ClusterSdnVNetsPanel from './ClusterSdnVNetsPanel'
import ClusterSdnOptionsPanel from './ClusterSdnOptionsPanel'
import ClusterSdnIpamPanel from './ClusterSdnIpamPanel'
import ClusterSdnVNetFirewallPanel from './ClusterSdnVNetFirewallPanel'
import ClusterSdnFabricsPanel from './ClusterSdnFabricsPanel'
import { applyPercent, applyProgress, nodesOutOfDate, reloadsLaunched, startApplyTracker, type ApplyProgress } from '@/lib/sdn/nodeStatus'
import { taskExit } from '@/lib/proxmox/taskExit'

import type { SdnStatusResponse } from './types'

interface Props {
  connId: string
}

const STATUS_POLL_INTERVAL_MS = 30_000
const TASK_POLL_INTERVAL_MS = 2_000
const TASK_POLL_MAX_MS = 5 * 60_000
const NODE_SETTLE_INTERVAL_MS = 3_000
const NODE_SETTLE_MAX_MS = 30_000
/** Proxmox republishes the node SDN states in /cluster/resources about this often. */
const NODE_PUBLISH_CYCLE_MS = 10_000

export default function ClusterSdnTab({ connId }: Props) {
  const t = useTranslations()
  const rbac = useRBAC()
  const canManage = rbac?.hasPermission?.('connection.manage') ?? false

  const [sdnTab, setSdnTab] = useState(0)
  const [status, setStatus] = useState<SdnStatusResponse | null>(null)
  const [applyDialogOpen, setApplyDialogOpen] = useState(false)
  const [applying, setApplying] = useState(false)
  const [toast, setToast] = useState<{ kind: 'success' | 'error' | 'warning' | 'info'; text: string } | null>(null)
  const applyingRef = useRef(false)
  const [progress, setProgress] = useState<ApplyProgress | null>(null)

  // Status: one read in flight at a time, the next one scheduled after the
  // answer, none while the browser tab is hidden (it reads /cluster/resources).
  const refreshStatus = useCallback(async (): Promise<SdnStatusResponse | null> => {
    try {
      const res = await fetch(`/api/v1/connections/${connId}/sdn/status`, { cache: 'no-store' })
      const body = await res.json()
      if (!res.ok) return null
      setStatus(body.data)
      return body.data as SdnStatusResponse
    } catch {
      // Silent: banner is a nice-to-have; do not block sub-tab work.
      return null
    }
  }, [connId])

  useEffect(() => {
    let stopped = false
    let timer: number | undefined
    const tick = async () => {
      if (!document.hidden) await refreshStatus()
      if (!stopped) timer = window.setTimeout(tick, STATUS_POLL_INTERVAL_MS)
    }
    void tick()
    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [refreshStatus])

  // Proxmox republishes the node states about every 10 s: after the apply
  // task, read them until `done` says every node is accounted for, within a bound.
  const settleNodes = useCallback(async (done: (s: SdnStatusResponse) => boolean): Promise<SdnStatusResponse | null> => {
    const deadline = Date.now() + NODE_SETTLE_MAX_MS
    let last: SdnStatusResponse | null = null
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, NODE_SETTLE_INTERVAL_MS))
      last = (await refreshStatus()) ?? last
      if (last && done(last)) break
    }
    return last
  }, [refreshStatus])

  // `onTick` runs after each task read: the node states are read alongside,
  // so the progress bar follows the nodes while the task runs.
  const pollTask = useCallback(async (upid: string, onTick?: (task: any) => Promise<void>): Promise<'ok' | 'failed' | 'timeout'> => {
    // Proxmox UPID is of form UPID:<node>:<pid_hex>:<pstart_hex>:<start_hex>:<type>:<id>:<user>:
    const node = upid.split(':')[1] || ''
    const deadline = Date.now() + TASK_POLL_MAX_MS
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, TASK_POLL_INTERVAL_MS))
      let task: any = null
      try {
        const res = await fetch(
          `/api/v1/tasks/${encodeURIComponent(connId)}/${encodeURIComponent(node)}/${encodeURIComponent(upid)}`,
          { cache: 'no-store' },
        )
        if (res.ok) {
          const body = await res.json()
          task = body
          if (body.status === 'stopped') {
            return taskExit(body.exitstatus) === 'failed' ? 'failed' : 'ok'
          }
        }
      } catch {
        // transient; keep polling
      }
      await onTick?.(task)
    }
    return 'timeout'
  }, [connId])

  const performApply = useCallback(async () => {
    if (applyingRef.current) return
    applyingRef.current = true
    setApplying(true)
    setToast(null)
    const startNodes = status?.nodes ?? []
    const tracker = startApplyTracker(startNodes)
    let nodes = startNodes
    let launched: string[] = []
    const show = (taskDone: boolean, settled: boolean) => {
      const p = applyProgress(tracker, nodes, launched, taskDone, settled)
      setProgress(p)
      return p
    }
    show(false, false)
    try {
      const res = await fetch(`/api/v1/connections/${connId}/sdn/apply`, { method: 'POST' })
      const body = await res.json()
      if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`)
      const upid: string = body.data?.upid
      if (!upid) throw new Error('No UPID returned')
      const result = await pollTask(upid, async (task) => {
        launched = reloadsLaunched(task?.logs)
        nodes = (await refreshStatus())?.nodes ?? nodes
        show(false, false)
      })
      if (result === 'ok') {
        const taskEnd = Date.now()
        let final = show(true, false)
        await settleNodes((s) => {
          nodes = s.nodes ?? nodes
          const settled = Date.now() - taskEnd >= NODE_PUBLISH_CYCLE_MS
          final = show(true, settled)
          // A node in error stays so: stop once the states are trustworthy and none is still reloading.
          return final.waiting.length === 0 || (settled && !nodes.some((n) => n.status === 'pending'))
        })
        const inError = nodes.filter((n) => n.status === 'error').map((n) => n.node)
        if (inError.length > 0) {
          setToast({ kind: 'error', text: t('sdn.apply.toast.nodesError', { nodes: inError.join(', ') }) })
        } else if (final.waiting.length > 0) {
          setToast({ kind: 'warning', text: t('sdn.apply.toast.nodesPending', { nodes: final.waiting.join(', ') }) })
        } else if (final.total > 0) {
          setToast({ kind: 'success', text: t('sdn.apply.toast.successNodes', { count: final.total }) })
        } else {
          setToast({ kind: 'success', text: t('sdn.apply.toast.success') })
        }
      } else if (result === 'timeout') {
        setToast({ kind: 'error', text: t('sdn.apply.toast.failed', { error: 'timeout' }) })
        void refreshStatus()
      } else {
        setToast({ kind: 'error', text: t('sdn.apply.toast.failed', { error: 'task failed' }) })
        void refreshStatus()
      }
    } catch (e: any) {
      setToast(null)
      setToast({ kind: 'error', text: t('sdn.apply.toast.failed', { error: e?.message || String(e) }) })
    } finally {
      applyingRef.current = false
      setApplying(false)
      setProgress(null)
    }
  }, [connId, pollTask, refreshStatus, settleNodes, status, t])

  const pending = Boolean(status?.pending)
  const outOfDate = nodesOutOfDate(status?.nodes ?? [])
  // An older status payload has no configPending: then pending means config.
  const showConfigPending = status?.configPending ?? (outOfDate.pending.length + outOfDate.error.length === 0)
  const applyDisabled = !pending || !canManage || applying
  const applyTooltip = !canManage
    ? t('sdn.apply.tooltip.noPermission')
    : !pending
      ? t('sdn.apply.tooltip.noPending')
      : ''

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', borderBottom: 1, borderColor: 'divider', px: 2 }}>
        <Tabs
          value={sdnTab}
          onChange={(_e, v) => setSdnTab(v)}
          sx={{ flex: 1, minWidth: 0 }}
          variant="scrollable"
          scrollButtons="auto"
        >
          <Tab label={<Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}><i className="ri-grid-line" style={{ fontSize: 16 }} />{t('sdn.subtab.zones')}</Box>} />
          <Tab label={<Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}><i className="ri-share-line" style={{ fontSize: 16 }} />{t('sdn.subtab.vnets')}</Box>} />
          <Tab label={<Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}><i className="ri-settings-3-line" style={{ fontSize: 16 }} />{t('sdn.subtab.options')}</Box>} />
          <Tab label={<Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}><i className="ri-router-line" style={{ fontSize: 16 }} />{t('sdn.subtab.ipam')}</Box>} />
          <Tab label={<Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}><i className="ri-shield-keyhole-line" style={{ fontSize: 16 }} />{t('sdn.subtab.vnetFirewall')}</Box>} />
          <Tab label={<Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}><i className="ri-node-tree" style={{ fontSize: 16 }} />{t('sdn.subtab.fabrics')}</Box>} />
        </Tabs>
        <Tooltip title={applyTooltip} arrow disableHoverListener={!applyTooltip}>
          <span>
            <Button
              variant="contained"
              color="primary"
              size="small"
              disabled={applyDisabled}
              onClick={() => setApplyDialogOpen(true)}
              startIcon={applying ? <CircularProgress size={14} color="inherit" /> : <i className="ri-check-double-line" />}
              sx={{ ml: 2, flexShrink: 0 }}
            >
              {t('sdn.apply.button')}
            </Button>
          </span>
        </Tooltip>
      </Box>

      {progress && (
        <Box role="status" sx={{ mx: 2, mt: 1.5, mb: 0.5 }}>
          <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1, minWidth: 0, typography: 'body2' }}>
            <Box component="span" sx={{ flexShrink: 0 }}>
              {progress.total === 0
                ? t('sdn.apply.toast.applying')
                : progress.current
                  ? t('sdn.apply.progress.reloading', { node: progress.current, index: progress.launched, total: progress.total })
                  : progress.launched < progress.total
                    ? t('sdn.apply.progress.starting')
                    : t('sdn.apply.progress.confirming', { done: progress.confirmed, total: progress.total })}
            </Box>
            {!progress.current && progress.launched === progress.total && progress.total > 0 && progress.waiting.length > 0 && (
              <Box component="span" sx={{ color: 'text.secondary', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {t('sdn.apply.progress.waiting', { nodes: progress.waiting.join(', ') })}
              </Box>
            )}
          </Box>
          <LinearProgress
            variant={progress.total > 0 ? 'determinate' : 'indeterminate'}
            value={progress.total > 0 ? applyPercent(progress) : undefined}
            aria-label={t('sdn.apply.progress.label')}
            sx={{ mt: 0.75, height: 6, borderRadius: 3 }}
          />
        </Box>
      )}

      {pending && !progress && (
        <Alert severity={outOfDate.error.length > 0 ? 'error' : 'warning'} sx={{ mx: 2, mt: 1, py: 0.5 }}>
          {showConfigPending && (
            <Box component="span" sx={{ display: 'block' }}>{t('sdn.banner.pending')}</Box>
          )}
          {outOfDate.pending.length > 0 && (
            <Box component="span" sx={{ display: 'block' }}>{t('sdn.banner.nodesPending', { nodes: outOfDate.pending.join(', ') })}</Box>
          )}
          {outOfDate.error.length > 0 && (
            <Box component="span" sx={{ display: 'block' }}>{t('sdn.banner.nodesError', { nodes: outOfDate.error.join(', ') })}</Box>
          )}
        </Alert>
      )}

      <Box sx={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
        {sdnTab === 0 && (
          <ClusterSdnZonesPanel
            connId={connId}
            canManage={canManage}
            nodes={status?.nodes}
            ipamBackends={status?.ipamBackends}
            onChanged={() => void refreshStatus()}
          />
        )}
        {sdnTab === 1 && <ClusterSdnVNetsPanel connId={connId} canManage={canManage} onChanged={() => void refreshStatus()} />}
        {sdnTab === 2 && <ClusterSdnOptionsPanel connId={connId} />}
        {sdnTab === 3 && <ClusterSdnIpamPanel connId={connId} />}
        {sdnTab === 4 && <ClusterSdnVNetFirewallPanel connId={connId} />}
        {sdnTab === 5 && <ClusterSdnFabricsPanel connId={connId} />}
      </Box>

      <Dialog open={applyDialogOpen} onClose={() => !applying && setApplyDialogOpen(false)}>
        <DialogTitle>{t('sdn.apply.dialog.title')}</DialogTitle>
        <DialogContent>
          <DialogContentText>{t('sdn.apply.dialog.body')}</DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setApplyDialogOpen(false)} disabled={applying}>
            {t('sdn.apply.dialog.cancel')}
          </Button>
          <Button
            color="primary"
            variant="contained"
            disabled={applying}
            onClick={() => {
              setApplyDialogOpen(false)
              void performApply()
            }}
          >
            {t('sdn.apply.dialog.confirm')}
          </Button>
        </DialogActions>
      </Dialog>

      <Snackbar
        key={toast?.kind ?? 'none'}
        open={!!toast}
        autoHideDuration={toast?.kind === 'info' ? null : 5000}
        onClose={() => setToast(null)}
      >
        {toast ? (
          <Alert severity={toast.kind} onClose={() => setToast(null)}>{toast.text}</Alert>
        ) : undefined}
      </Snackbar>
    </Box>
  )
}
