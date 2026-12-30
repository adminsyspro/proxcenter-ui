'use client'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Divider, IconButton,
  LinearProgress, MenuItem, Select, TextField, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import type { WorkerLayout } from '@/lib/k8s/provisionOrchestrator'
import { MAX_WORKERS_PER_CHANGE, nextWorkerNames, proposeAddresses, skipTakenVmids } from '@/lib/k8s/workers'
import { nodesWaiting, type ExpectedNode } from '@/lib/k8s/pendingNodes'
import { SMALL_SELECT_SX } from '@/components/settings/VdcQuotaRow'
import { SizeSlider, CORES_MARKS, MEMORY_MARKS, DISK_MARKS, formatCores, formatMemory, formatDisk } from '@/components/k8s/SizeSlider'
import { MIN_CORES, MIN_MEMORY, MIN_DISK } from '@/lib/k8s/provision/types'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import type { UpgradeProgress } from '@/lib/k8s/upgradeProgress'
import { UpgradeDetailsDialog, UpgradeDetailsLink } from './UpgradeDetails'
import { hostFits, type HostReading } from '@/lib/k8s/provision/hostChoices'
import { autoPlace, diskShortfalls, type HostCapacity } from '@/lib/k8s/provision/placement'
import { HostOptionContent } from '@/components/k8s/provision/HostOptionContent'
import { useK8sNodeQuota } from '@/components/k8s/license/useK8sNodeQuota'
import { nodeQuotaErrorText, precheckRefusal, quotaRefusalText } from '@/components/k8s/license/quotaText'

export interface WorkerChangeState {
  status: string
  phase: string
  progress: number
  error: string | null
  layout: WorkerLayout | null
  /** The upgrade running, or the one that just failed, node by node. */
  upgrade?: UpgradeProgress | null
}

const POLL_MS = 5000
/** After a worker change, how long the new nodes are waited for, and how often they are looked for. */
const JOIN_WAIT_MS = 10 * 60 * 1000
const JOIN_POLL_MS = 10_000
/** Label column of the add-workers dialog: every line starts its controls there. */
const LABEL_WIDTH = 160

/**
 * The deployment behind a cluster ProxCenter deployed: its layout and where a
 * worker change stands. null for an imported cluster. Polls while a change
 * runs, and calls onSettled once it ends.
 */
// `enabled` false: the caller holds no right on the whole cluster (a project
// member), and the workers route is not read at all.
export function useWorkerChange(clusterId: string, onSettled?: () => void, enabled = true) {
  const [state, setState] = useState<WorkerChangeState | null>(null)
  const settledRef = useRef(onSettled)
  settledRef.current = onSettled
  const runningRef = useRef(false)
  // The commands a sync gives back (a token pasted by hand, rights Proxmox refused), for the screen to show.
  const [csiCommands, setCsiCommands] = useState<string[] | null>(null)
  // The nodes being added that Kubernetes does not list ready yet: the Nodes
  // table shows them at once, waiting, from the start of the change. Kept in
  // the tab's storage: the run lists a new worker only once its VM exists.
  const [pending, setPendingState] = useState<ExpectedNode[]>(() => readPending(clusterId))
  const pendingRef = useRef(pending)
  const setPending = useCallback((nodes: ExpectedNode[]) => {
    pendingRef.current = nodes
    setPendingState(nodes)
    writePending(clusterId, nodes)
  }, [clusterId])

  const syncCsi = useCallback(async () => {
    const sync = (await fetch(`/api/v1/k8s/clusters/${clusterId}/infra/sync`, { method: 'POST' }).then(r => r.json()).catch(() => null)) as { acl?: { commands?: unknown } } | null
    const commands = Array.isArray(sync?.acl?.commands) ? sync.acl.commands.map(String) : []
    if (commands.length) setCsiCommands(commands)
  }, [clusterId])

  const unmountedRef = useRef(false)
  // Reset on every mount: React mounts effects twice in development.
  useEffect(() => {
    unmountedRef.current = false
    return () => { unmountedRef.current = true }
  }, [])

  const afterJoin = useCallback(async (layout: WorkerLayout) => {
    const expected = [...layout.controlPlane, ...layout.workers].map(n => ({ name: n.name, ip: n.ip }))
    const deadline = Date.now() + JOIN_WAIT_MS
    while (!unmountedRef.current && Date.now() < deadline) {
      const nodes = await fetch(`/api/v1/k8s/clusters/${clusterId}/resources?kind=node`, { cache: 'no-store' })
        .then(r => r.json()).then(b => (Array.isArray(b?.items) ? b.items : null)).catch(() => null)
      if (nodes) {
        const waiting = nodesWaiting(expected, nodes)
        if (!unmountedRef.current) setPending(waiting)
        if (waiting.length === 0) {
          await syncCsi()
          await fetch(`/api/v1/k8s/clusters/${clusterId}/workers`, { cache: 'no-store' }).catch(() => null)
          return
        }
      }
      await new Promise(r => setTimeout(r, JOIN_POLL_MS))
    }
    if (!unmountedRef.current) setPending([])
  }, [clusterId, syncCsi, setPending])

  const load = useCallback(async () => {
    const res = await fetch(`/api/v1/k8s/clusters/${clusterId}/workers`, { cache: 'no-store' }).catch(() => null)
    if (!res?.ok) { setState(null); return null }
    const body = (await res.json().catch(() => null)) as WorkerChangeState | null
    setState(body)
    const running = body?.status === 'scaling'
    // Workers kept waiting from before a reload, the change over meanwhile:
    // gone if it failed, else followed until they join.
    if (!runningRef.current && !running && pendingRef.current.length > 0) {
      if (body?.layout && !body.error) void afterJoin(body.layout)
      else setPending([])
    }
    if (runningRef.current && !running) {
      // New or removed node VMs: the Proxmox CSI driver's rights and zones follow (404 without the driver).
      void syncCsi()
      // Added workers join a minute or two after their VM exists: once they all have, the
      // driver follows them too, and the route reads the run again (node mapping, DRS rules).
      if (body?.layout && !body.error) void afterJoin(body.layout)
      else setPending([])
      settledRef.current?.()
    }
    runningRef.current = running
    return body
  }, [clusterId, syncCsi, afterJoin, setPending])

  useEffect(() => { if (enabled) void load() }, [load, enabled])
  useEffect(() => {
    if (!enabled || state?.status !== 'scaling') return
    const timer = setInterval(() => { void load() }, POLL_MS)
    return () => clearInterval(timer)
  }, [state?.status, load, enabled])

  return {
    state, reload: load, csiCommands, dismissCsiCommands: () => setCsiCommands(null),
    pending,
    /** The workers a change just started to add: shown waiting until they join. */
    expectNodes: (nodes: ExpectedNode[]) => setPending(nodes),
  }
}

/**
 * Progress or outcome of a worker change or an upgrade, above the node table.
 * The upgrade details stay open when the upgrade ends and the banner goes:
 * they then show how it ended.
 */
export function WorkerChangeBanner({ state, onDismissError }: { state: WorkerChangeState | null; onDismissError: () => void }) {
  const [details, setDetails] = useState(false)
  const dialog = details && state?.upgrade ? <UpgradeDetailsDialog upgrade={state.upgrade} onClose={() => setDetails(false)} /> : null
  return (
    <>
      <BannerBody state={state} onDismissError={onDismissError} onDetails={() => setDetails(true)} />
      {dialog}
    </>
  )
}

function BannerBody({ state, onDismissError, onDetails }: { state: WorkerChangeState | null; onDismissError: () => void; onDetails: () => void }) {
  const t = useTranslations('kubernetes.workers')
  const tUpgrade = useTranslations('kubernetes.upgrade')
  if (!state) return null
  const upgrade = state.phase === 'upgrade'
  if (state.status === 'scaling') {
    return (
      <Box sx={{ mb: 1.5, p: 1.5, border: '1px solid', borderColor: 'divider', borderRadius: 1, bgcolor: 'background.paper' }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <K8sSpinner size={14} />
          <Typography variant="body2" sx={{ fontWeight: 600 }}>{upgrade ? tUpgrade('running') : t('changing')}</Typography>
          <Box sx={{ flex: 1 }} />
          {upgrade && state.upgrade && <UpgradeDetailsLink onOpen={onDetails} />}
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>{state.progress}%</Typography>
        </Box>
        <LinearProgress variant="determinate" value={state.progress} sx={{ mt: 1, height: 4, borderRadius: 2 }} />
      </Box>
    )
  }
  if (state.error && state.phase === 'workers') {
    return <Alert severity="error" sx={{ mb: 1.5 }} onClose={onDismissError}>{t('failed', { message: state.error })}</Alert>
  }
  if (state.error && upgrade) {
    return (
      <Alert
        severity="error" sx={{ mb: 1.5 }} onClose={onDismissError}
        // An action replaces the Alert's close button: both go in it.
        action={state.upgrade ? (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
            <UpgradeDetailsLink onOpen={onDetails} />
            <IconButton size="small" color="inherit" aria-label={tUpgrade('dismiss')} onClick={onDismissError}><i className="ri-close-line" style={{ fontSize: 18 }} /></IconButton>
          </Box>
        ) : undefined}
      >
        {tUpgrade('failed', { message: state.error })}
      </Alert>
    )
  }
  return null
}

/**
 * The online hosts of the cluster's connection that offer its datastores and
 * bridge, so that a new worker can go there. null while they are read, or for
 * a layout that does not say where the cluster lives. One host list read, then
 * one storage list and one network list per host, when the dialog opens.
 */
function useWorkerHosts(layout: WorkerLayout): { hosts: (HostCapacity & { cpu?: number })[] | null; storages: Record<string, HostReading['storages']> } {
  const [hosts, setHosts] = useState<(HostCapacity & { cpu?: number })[] | null>(null)
  const [storages, setStorages] = useState<Record<string, HostReading['storages']>>({})
  const { connectionId, imageDatastore, vmDatastore, snippetDatastore, bridge } = layout
  useEffect(() => {
    if (!connectionId) return
    let stale = false
    const base = `/api/v1/connections/${encodeURIComponent(connectionId)}`
    const json = (url: string) => fetch(url).then(r => r.json())
    void (async () => {
      const nodes = ((await json(`${base}/nodes`))?.data ?? []) as (HostCapacity & { status?: string; cpu?: number })[]
      const online = nodes.filter(n => n.status === 'online')
      const fits = await Promise.all(online.map(async n => {
        const [st, nc] = await Promise.all([
          json(`${base}/nodes/${encodeURIComponent(n.node)}/storages`),
          json(`${base}/network-choices?node=${encodeURIComponent(n.node)}`),
        ])
        const reading: HostReading = { storages: st?.data ?? [], choices: Array.isArray(nc?.data) ? nc.data : [] }
        return { fits: hostFits(reading, { imageDatastore, vmDatastore, snippetDatastore, bridge }), storages: reading.storages }
      }))
      if (stale) return
      setStorages(Object.fromEntries(online.map((n, i) => [n.node, fits[i].storages])))
      setHosts(online.filter((_, i) => fits[i].fits).map(n => ({ node: n.node, cpu: n.cpu, mem: n.mem, maxmem: n.maxmem })))
    })().catch(() => { if (!stale) setHosts([]) })
    return () => { stale = true }
  }, [connectionId, imageDatastore, vmDatastore, snippetDatastore, bridge])
  return { hosts, storages }
}

const pendingKey = (clusterId: string) => `pxc-k8s-pending-workers:${clusterId}`

/** The workers a change of this cluster was adding, kept by the tab across a reload. */
function readPending(clusterId: string): ExpectedNode[] {
  try {
    const raw = JSON.parse(sessionStorage.getItem(pendingKey(clusterId)) ?? '[]')
    return Array.isArray(raw)
      ? raw.filter(n => typeof n?.name === 'string').map(n => ({ name: n.name as string, ip: String(n.ip ?? '') }))
      : []
  } catch {
    return []
  }
}

function writePending(clusterId: string, nodes: ExpectedNode[]): void {
  try {
    if (nodes.length > 0) sessionStorage.setItem(pendingKey(clusterId), JSON.stringify(nodes))
    else sessionStorage.removeItem(pendingKey(clusterId))
  } catch {
    // Storage refused (private mode, quota): the row shows until a reload.
  }
}

function errorText(t: ReturnType<typeof useTranslations>, code: string | undefined, vmids?: unknown): string {
  if (code === 'vmid_taken' && Array.isArray(vmids)) return t('error.vmid_taken', { vmids: vmids.join(', ') })
  const key = `error.${code}`
  return code && t.has(key) ? t(key) : t('error.generic')
}

/**
 * The VMIDs the guests of the connection hold, read once when the dialog
 * opens (one cluster resource list); null until then. The route checks the
 * VMIDs again when the change is sent.
 */
function useConnectionVmids(connectionId: string | undefined): number[] | null {
  const [vmids, setVmids] = useState<number[] | null>(null)
  useEffect(() => {
    if (!connectionId) return
    let stale = false
    fetch(`/api/v1/connections/${encodeURIComponent(connectionId)}/resources`)
      .then(r => r.json())
      .then(body => {
        const guests: { vmid?: unknown }[] = Array.isArray(body?.data) ? body.data : []
        if (!stale) setVmids(guests.map(g => Number(g.vmid)).filter(v => Number.isInteger(v)))
      })
      .catch(() => { if (!stale) setVmids([]) })
    return () => { stale = true }
  }, [connectionId])
  return vmids
}

/**
 * Adds up to MAX_WORKERS_PER_CHANGE workers, with proposed addresses and
 * VMIDs. Their size starts from the cluster's worker sizing and applies to
 * the new workers only: the deployed ones are not resized.
 */
export function AddWorkersDialog({
  clusterId, clusterName, layout, onClose, onStarted,
}: {
  clusterId: string
  clusterName: string
  layout: WorkerLayout
  onClose: () => void
  /** The change started: the workers it adds, to show waiting at once. */
  onStarted: (added: ExpectedNode[]) => void
}) {
  const t = useTranslations('kubernetes.workers')
  const [count, setCount] = useState(1)
  const [size, setSize] = useState({ cores: layout.workerCores, memory: layout.workerMemory, disk: layout.workerDisk })
  const [rows, setRows] = useState<{ ip: string; vmid: number; pveNode?: string }[]>(() => proposeAddresses(layout, 1))
  const tPlace = useTranslations('kubernetes.provision.topology')
  const { hosts, storages } = useWorkerHosts(layout)
  const clusterVmids = useConnectionVmids(layout.connectionId)
  // Once the cluster's VMIDs are known, the rows proposed before move off the ones held.
  const [seenVmids, setSeenVmids] = useState<number[] | null>(null)
  if (clusterVmids && clusterVmids !== seenVmids) {
    setSeenVmids(clusterVmids)
    setRows(prev => skipTakenVmids(prev, clusterVmids))
  }
  // Each new worker goes on the host with the most memory left, unless one was picked.
  const auto = useMemo(() => autoPlace(hosts ?? [], 0, rows.length, 0, size.memory).workers, [hosts, rows.length, size.memory])
  const placedRows = rows.map((r, i) => (r.pveNode || !hosts?.length ? r : { ...r, pveNode: auto[i] }))
  const shortfalls = layout.vmDatastore
    ? diskShortfalls(storages, layout.vmDatastore, { controlPlane: [], workers: placedRows.map(r => r.pveNode ?? layout.pveNode ?? '') }, 0, placedRows.map(() => size.disk))
    : []
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const names = nextWorkerNames(clusterName, layout, count)
  // The K8S add-on quota, known before the call: workers that would take the
  // installation above its nodes licensed are refused here already.
  const tRoot = useTranslations()
  const { figures: nodeQuota, full: nodeQuotaFull } = useK8sNodeQuota(true)
  const quotaRefusal = precheckRefusal(nodeQuota, count, nodeQuotaFull)

  const changeCount = (n: number) => {
    setCount(n)
    // Keep what was typed, propose the rest after it.
    setRows(prev => {
      const kept = prev.slice(0, n)
      // The VMIDs of the kept rows count as taken, as do the cluster's.
      const more = proposeAddresses(layout, n - kept.length, kept.map(r => r.ip), [...(clusterVmids ?? []), ...kept.map(r => r.vmid)])
      return [...kept, ...more]
    })
  }

  const submit = async () => {
    setBusy(true)
    setError(null)
    const res = await fetch(`/api/v1/k8s/clusters/${clusterId}/workers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ add: placedRows.map(r => ({ ...r, ...size })) }),
    }).catch(() => null)
    const body = await res?.json().catch(() => null)
    setBusy(false)
    if (res?.ok) {
      const added: ExpectedNode[] = Array.isArray(body?.added)
        ? body.added.filter((w: { name?: unknown; ip?: unknown }) => typeof w?.name === 'string').map((w: { name: string; ip?: unknown }) => ({ name: w.name, ip: String(w.ip ?? '') }))
        : []
      onStarted(added)
      return
    }
    const quotaText = nodeQuotaErrorText(tRoot, body)
    if (quotaText) { setError(quotaText); return }
    setError(body?.error === 'invalid_request' && body?.message ? t('error.invalid', { message: body.message }) : errorText(t, body?.error, body?.vmids))
  }

  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle>{t('addTitle', { cluster: clusterName })}</DialogTitle>
      <DialogContent sx={{ pt: '20px !important' }}>
        {/* One setting a line: the count and size shared by the new workers,
            then each worker with its address, VM ID and host. */}
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
            <Typography sx={{ width: LABEL_WIDTH, flexShrink: 0 }}>{t('count')}</Typography>
            <Select size="small" value={count} onChange={e => changeCount(Number(e.target.value))} sx={{ ...SMALL_SELECT_SX, width: 90 }}>
              {Array.from({ length: MAX_WORKERS_PER_CHANGE }, (_, i) => i + 1).map(n => <MenuItem key={n} value={n}>{n}</MenuItem>)}
            </Select>
          </Box>
          <SizeSlider labelWidth={LABEL_WIDTH} label={t('sizeCores')} value={size.cores} min={MIN_CORES} marks={CORES_MARKS} unit="vCPU" onChange={v => setSize(p => ({ ...p, cores: v }))} formatValue={formatCores} />
          <SizeSlider labelWidth={LABEL_WIDTH} label={t('sizeMemory')} value={size.memory} min={MIN_MEMORY} marks={MEMORY_MARKS} unit="MB" onChange={v => setSize(p => ({ ...p, memory: v }))} formatValue={formatMemory} />
          <SizeSlider labelWidth={LABEL_WIDTH} label={t('sizeDisk')} value={size.disk} min={MIN_DISK} marks={DISK_MARKS} unit="GB" onChange={v => setSize(p => ({ ...p, disk: v }))} formatValue={formatDisk} />
          <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block' }}>{t('addHelp')}</Typography>
          {placedRows.map((r, i) => (
            <Box key={names[i]} sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <Divider sx={{ mt: 0.5 }} />
              <Typography variant="body2" noWrap title={names[i]} sx={{ fontWeight: 600 }}>{names[i]}</Typography>
              <TextField
                size="small" fullWidth label={t('ip')} value={r.ip}
                onChange={e => setRows(prev => prev.map((p, j) => (j === i ? { ...p, ip: e.target.value.trim() } : p)))}
              />
              <TextField
                size="small" fullWidth label={t('vmid')} type="number" value={r.vmid}
                onChange={e => setRows(prev => prev.map((p, j) => (j === i ? { ...p, vmid: Number(e.target.value) } : p)))}
              />
              {hosts && hosts.length > 0 && (
                <TextField
                  select size="small" fullWidth label={t('host')} value={r.pveNode ?? ''} sx={SMALL_SELECT_SX}
                  onChange={e => setRows(prev => prev.map((p, j) => (j === i ? { ...p, pveNode: e.target.value } : p)))}
                >
                  {hosts.map(h => <MenuItem key={h.node} value={h.node}><HostOptionContent host={h} /></MenuItem>)}
                </TextField>
              )}
            </Box>
          ))}
        </Box>
        {shortfalls.length > 0 && (
          <Alert severity="warning" variant="outlined" sx={{ mt: 1.5 }}>
            {tPlace('diskShort', {
              datastore: layout.vmDatastore ?? '',
              hosts: shortfalls.map(d => tPlace('diskShortHost', { host: d.host || tPlace('sharedDatastore'), need: d.needGiB, avail: d.availGiB })).join(', '),
            })}
          </Alert>
        )}
        {quotaRefusal && !error && <Alert severity="error" sx={{ mt: 1.5 }}>{quotaRefusalText(tRoot, quotaRefusal)}</Alert>}
        {error && <Alert severity="error" sx={{ mt: 1.5 }}>{error}</Alert>}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{t('cancel')}</Button>
        <Button variant="contained" onClick={() => { void submit() }} disabled={busy || rows.length !== count || !!quotaRefusal} startIcon={busy ? <K8sSpinner size={14} /> : <i className="ri-add-line" />}>
          {t('add', { count })}
        </Button>
      </DialogActions>
    </Dialog>
  )
}

/**
 * Removes one worker: drain (which cordons it), then the orchestrator
 * destroys its VM. The drain is the explorer's own, so its progress shows on
 * the node row as usual.
 */
export function RemoveWorkerDialog({
  clusterId, nodeName, drain, onClose, onStarted,
}: {
  clusterId: string
  nodeName: string
  /** Runs the explorer's drain loop; resolves with its final phase. */
  drain: (nodeName: string) => Promise<string>
  onClose: () => void
  onStarted: () => void
}) {
  const t = useTranslations('kubernetes.workers')
  const [step, setStep] = useState<'confirm' | 'draining' | 'removing'>('confirm')
  const [error, setError] = useState<string | null>(null)

  const run = async () => {
    setError(null)
    setStep('draining')
    const phase = await drain(nodeName)
    if (phase !== 'done') { setStep('confirm'); setError(t('error.drain')); return }
    setStep('removing')
    const res = await fetch(`/api/v1/k8s/clusters/${clusterId}/workers`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ remove: [nodeName] }),
    }).catch(() => null)
    const body = await res?.json().catch(() => null)
    if (res?.ok) { onStarted(); return }
    setStep('confirm')
    setError(errorText(t, body?.error))
  }

  const busy = step !== 'confirm'
  return (
    <Dialog open onClose={busy ? undefined : onClose} maxWidth="xs" fullWidth>
      <DialogTitle>{t('removeTitle', { node: nodeName })}</DialogTitle>
      <DialogContent>
        <Typography variant="body2">{t('removeText')}</Typography>
        <Alert severity="warning" sx={{ mt: 1.5 }}>{t('removeWarning')}</Alert>
        {busy && (
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mt: 1.5 }}>
            <K8sSpinner size={14} />
            <Typography variant="body2">{step === 'draining' ? t('draining') : t('removing')}</Typography>
          </Box>
        )}
        {error && <Alert severity="error" sx={{ mt: 1.5 }}>{error}</Alert>}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} disabled={busy}>{t('cancel')}</Button>
        <Button color="error" variant="contained" onClick={() => { void run() }} disabled={busy}>{t('remove')}</Button>
      </DialogActions>
    </Dialog>
  )
}
