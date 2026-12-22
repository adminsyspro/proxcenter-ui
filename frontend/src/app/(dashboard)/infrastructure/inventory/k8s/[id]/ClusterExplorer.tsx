'use client'
import { useEffect, useMemo, useState, useCallback, useRef } from 'react'
import {
  Box,
  Select, MenuItem, IconButton, Typography, Alert, Stack,
  Dialog, DialogTitle, DialogActions, Button, Tooltip,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import { useRBAC } from '@/contexts/RBACContext'
import { NAV_GROUPS, kindByApiKind, OVERVIEW_ICON } from '@/lib/k8s/resourceKinds'
import { useK8sResource } from '@/lib/k8s/useK8sResource'
import { postNodeOp, DRAIN_BACKOFF_MS, drainStateOf, type DrainRowState } from '@/lib/k8s/nodeOpsClient'
import { shouldContinueDrain, type DrainResult } from '@/lib/k8s/nodeDrain'
import { NodeDrainDialog } from './NodeDrainDialog'
import { WorkloadActionDialog } from './WorkloadActionDialog'
import type { WorkloadAction } from '@/lib/k8s/workloadActions'
import { panelMessage } from '@/lib/k8s/panelState'
import type { ResourceListItem, NodeMetricsResult, PodMetricsResult } from '@/lib/k8s/types'
import { perNodeUtilization } from '@/lib/k8s/metrics'
import { healthDotColor, type K8sClusterRow, type K8sHealthState } from '../ClusterCard'
import { ResourceTable } from './ResourceTable'
import { KindIcon } from './KindIcon'
import { ResourceDrawer } from './ResourceDrawer'
import { ClusterOverview } from './ClusterOverview'
import { CommandsBlock } from '@/components/k8s/CommandsBlock'
import { HelmView } from './helm/HelmView'
import { GitOpsView } from './gitops/GitOpsView'
import { GITOPS_ICON } from './gitops/gitopsUi'
import { VulnerabilitiesView } from './vulnerabilities/VulnerabilitiesView'
import { VULN_ICON } from './vulnerabilities/vulnUi'
import { PoliciesView } from './policies/PoliciesView'
import { POLICIES_ICON } from './policies/policiesUi'
import { CostsView } from './costs/CostsView'
import { COSTS_ICON } from './costs/costsUi'
import { TrafficView } from './traffic/TrafficView'
import { TRAFFIC_ICON } from './traffic/trafficUi'
import { useIntegrations } from './useIntegrations'
import { useLicense, Features } from '@/contexts/LicenseContext'
import { PodTerminalDialog } from './podAccess/PodTerminalDialog'
import { PodFilesDialog } from './podAccess/PodFilesDialog'
import { usePodShells } from './podAccess/usePodShells'
import { podIsRunning, type PodAccessMode } from './podAccess/podAccessUi'
import { HELM_ICON } from './helm/helmUi'
import { ApplicationsView } from './applications/ApplicationsView'
import { APPLICATIONS_ICON } from './applications/applicationsUi'
import { K8sTopologyView } from './K8sTopologyView'
import { HistoryView } from './HistoryView'
import { AccessView, ACCESS_ICON } from './access/AccessView'
import { RelaySessionsView, RELAY_SESSIONS_ICON } from './relay/RelaySessionsView'
import { AddWorkersDialog, RemoveWorkerDialog, WorkerChangeBanner, useWorkerChange } from './WorkerChange'
import { pendingRows, type ExpectedNode } from '@/lib/k8s/pendingNodes'
import { UpgradeDialog } from './UpgradeCluster'
import { ExplorerNav } from './ExplorerNav'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import K8sLoading from '@/components/k8s/K8sLoading'
import ClusterPullSecretButton from '../registries/ClusterPullSecretButton'
import { NamespaceDialog } from './namespaces/NamespaceDialog'
import { PROJECTS_ICON, ProjectsView } from './projects/ProjectsView'
import { BACKUPS_ICON, BackupsView } from './backups/BackupsView'
import { useProjects } from './projects/useProjects'
import { UserAccessDialog } from './userAccess/UserAccessDialog'
import { useRelayEnabled } from './portForward/useRelayEnabled'
import { CUSTOM_ICON, CustomResourcesView } from './CustomResourcesView'
import { YamlApplyDialog } from './yaml/YamlApplyDialog'
import { DeployAppDialog, type DeployTarget } from './deploy/DeployAppDialog'
import { useOpenConsole } from '@/components/console-windows/ConsoleWindowsProvider'
import { kubectlTarget } from '@/lib/console/windows'

/** How often the Nodes/Pods tables reload usage (metrics-server samples every 15-60 s). */
const METRICS_POLL_MS = 30_000

/** The cluster's audit lives in Compliance: admin.compliance and the Compliance feature. */
function useCanAuditCluster(): boolean {
  const { hasPermission } = useRBAC()
  const { hasFeature } = useLicense()
  return hasPermission('admin.compliance') && hasFeature(Features.COMPLIANCE)
}

/** The handler that opens a pod's terminal or files, none without k8s.exec. */
/** The views a project member may open: its projects, Helm (read-only), the policies of its namespaces (violations, network), the namespaces and the namespaced kinds. */
function memberView(view: string): boolean {
  return view === 'projects' || view === 'helm' || view === 'policies' || view === 'namespace' || kindByApiKind(view)?.scope === 'namespaced'
}

function podAccessOpener(canExec: boolean, set: (v: { mode: PodAccessMode; item: ResourceListItem }) => void) {
  if (!canExec) return undefined
  return (mode: PodAccessMode, item: ResourceListItem) => set({ mode, item })
}

export function ClusterExplorer({
  clusterId,
  clusterName,
  initialView,
  initialItem,
  onBack,
}: {
  clusterId: string
  clusterName?: string
  /** Deep-link the pane to a resource kind (apiKind, e.g. 'node' | 'pod') on
   *  mount and whenever it changes; undefined shows the overview. */
  initialView?: string
  /** A resource of that kind picked in the tree: its side panel opens. A new
   *  object per pick, so picking the same one again reopens it. */
  initialItem?: ResourceListItem
  onBack?: () => void
}) {
  const t = useTranslations('kubernetes.explorer')
  const tc = useTranslations('common')
  const tNodeOps = useTranslations('kubernetes.node.ops')
  const tInfra = useTranslations('kubernetes.infra')
  const tHistory = useTranslations('kubernetes.history')
  const tBackups = useTranslations('kubernetes.nodeBackups')
  const tAccess = useTranslations('kubernetes.access')
  const tHelm = useTranslations('kubernetes.helm')
  const tApps = useTranslations('kubernetes.applications')
  const tGitOps = useTranslations('kubernetes.gitops')
  const tVuln = useTranslations('kubernetes.vulnerabilities')
  const tPolicies = useTranslations('kubernetes.policies')
  const tCosts = useTranslations('kubernetes.costs')
  const tTraffic = useTranslations('kubernetes.traffic')
  const tWorkers = useTranslations('kubernetes.workers')
  const tNamespaces = useTranslations('kubernetes.namespaces')
  const tUpgrade = useTranslations('kubernetes.upgrade')
  const tProjects = useTranslations('kubernetes.projects')
  // The caller's rights on THIS cluster (a role can be scoped to one cluster):
  // cosmetic gates, every route checks again.
  const { hasPermissionOn, hasPermission, loading: rbacLoading } = useRBAC()
  // Day-2 actions, YAML, the kubectl console: k8s.manage on the cluster.
  const canManage = hasPermissionOn('k8s.manage', 'k8sCluster', clusterId)
  // Adding or removing workers creates and destroys VMs: k8s.provision held
  // globally (and the VM rights on the connection, checked by the route).
  const canProvision = hasPermissionOn('k8s.provision', 'k8sTenant', 'tenant')
  // A shell and the files of a pod's containers (the routes also check the platform switch).
  const canExec = hasPermissionOn('k8s.exec', 'k8sCluster', clusterId)
  const canAudit = useCanAuditCluster()
  const tExplorerAudit = useTranslations('compliance.kubernetes')
  const [podAccess, setPodAccess] = useState<{ mode: PodAccessMode; item: ResourceListItem } | null>(null)
  // A project member holds no right on the whole cluster, only in the
  // namespaces of its projects: the explorer shows those, never the
  // cluster-wide views. Its kubectl console and Helm writes act as itself in
  // the cluster (asSelf, when the cluster's relay is on).
  const clusterWide = hasPermissionOn('k8s.view', 'k8sCluster', clusterId)
  // The backups view: the whole cluster and the backups right (its route checks both again).
  const canSeeBackups = clusterWide && hasPermission('backup.view')
  // The S3 storages are shared by every cluster: managed by whoever manages Kubernetes in the organization.
  const canManageStorage = hasPermissionOn('k8s.manage', 'k8sTenant', 'tenant')
  const memberMode = !rbacLoading && !clusterWide
  const projects = useProjects(clusterId)
  const memberAccess = memberMode ? projects.access : null
  // Without k8s.manage on the whole cluster: what the user does acting as itself.
  const asSelf = canManage ? null : projects.access?.asSelf ?? null
  const helmWrite = asSelf?.helmWrite
  const manageInProject = (memberAccess?.manage?.length ?? 0) > 0
  const execInProject = (memberAccess?.exec?.length ?? 0) > 0
  const ownerProjects = projects.projects.filter(p => memberAccess?.namespaceProjects?.includes(p.id))
  const ownerNamespaces = new Set(ownerProjects.flatMap(p => p.namespaces))
  // Managing a project's members writes role assignments.
  const canAssign = hasPermission('admin.rbac')
  // Applying YAML and the deployment form: k8s.manage on the cluster, or in a
  // project. A project member applies as itself in the cluster, where its
  // role writes and while the cluster's relay is on; else it only reads, and
  // the buttons say so.
  const mayApply = canManage || (memberMode && manageInProject)
  const openPodAccess = podAccessOpener(canExec || (memberMode && execInProject), setPodAccess)

  const [pickedView, setView] = useState<string>(initialView ?? 'overview') // 'overview' | apiKind
  // A project member never sees a cluster-wide view: it lands on its projects.
  const view = memberMode && !memberView(pickedView) ? 'projects' : pickedView
  // The subject the access view opens with (from a binding's or a service account's drawer).
  const [accessSubject, setAccessSubject] = useState<string | undefined>(undefined)
  const [namespace, setNamespace] = useState('')
  const [selected, setSelected] = useState<ResourceListItem | null>(null)
  // The node whose drain-confirm dialog is open (from a table icon or the drawer).
  const [drainDialog, setDrainDialog] = useState<{ item: ResourceListItem } | null>(null)
  // Per-node background drain progress, keyed by node name (shown in table + drawer).
  const [drainStates, setDrainStates] = useState<Record<string, DrainRowState>>({})
  // Pending cordon/uncordon awaiting confirmation (table row action).
  const [cordonConfirm, setCordonConfirm] = useState<ResourceListItem | null>(null)
  // Inline error from a table-row cordon/uncordon (drain errors show in the drawer).
  const [nodeOpError, setNodeOpError] = useState<string | null>(null)
  // Open workload action dialog (table row), and the outcome line shown above the table.
  const [workloadDialog, setWorkloadDialog] = useState<{ action: WorkloadAction; item: ResourceListItem } | null>(null)
  const [workloadNotice, setWorkloadNotice] = useState<string | null>(null)
  const [createNamespaceOpen, setCreateNamespaceOpen] = useState(false)
  const [importYamlOpen, setImportYamlOpen] = useState(false)
  // The deployment form: a new application, or a Deployment to change.
  const [deployForm, setDeployForm] = useState<{ edit?: DeployTarget } | null>(null)
  // YAML the deployment form handed over to the YAML dialog (its way out).
  const [formYaml, setFormYaml] = useState<{ text: string; loaded?: string; edit?: DeployTarget } | null>(null)
  const [userAccessOpen, setUserAccessOpen] = useState(false)
  // Read again when the kubectl access dialog closes: the relay is turned on and off there.
  const relayEnabled = useRelayEnabled(clusterId, userAccessOpen)
  const openConsole = useOpenConsole()
  const [namespaceNotice, setNamespaceNotice] = useState<{ severity: 'success' | 'warning'; text: string } | null>(null)
  useEffect(() => { setWorkloadNotice(null) }, [view])
  const [yamlOpen, setYamlOpen] = useState(false)
  // False once the explorer unmounts, so a background drain loop stops touching state.
  const drainAliveRef = useRef(true)
  useEffect(() => { drainAliveRef.current = true; return () => { drainAliveRef.current = false } }, [])
  // Node names with a drain loop in flight - prevents a second concurrent loop.
  const drainingRef = useRef<Set<string>>(new Set())
  // Follow tree-driven deep-links: reset to the requested kind (or overview)
  // and open the picked resource, or close any open drawer/YAML (the previous
  // `selected` item belongs to the old kind). Runs only when the tree picks
  // again, so manual in-pane navigation is preserved.
  useEffect(() => {
    setView(initialView ?? 'overview')
    setSelected(initialItem ?? null)
    setYamlOpen(false)
  }, [initialView, initialItem])
  const [docHidden, setDocHidden] = useState(false)
  const [overviewTick, setOverviewTick] = useState(0)
  // Optional components (Trivy Operator, OpenCost): their views appear only when installed.
  // Both read the whole cluster: never called for a project member, nor before the rights are known.
  // A project member is told only whether Kyverno runs (the Violations tab of its Policies view).
  const integrations = useIntegrations(clusterId, overviewTick, !rbacLoading)
  // Bumped to reload the usage and pod counts of the Nodes/Pods tables: on a
  // timer, and when a node joins or leaves (its first sample comes later).
  const [metricsTick, setMetricsTick] = useState(0)
  const [namespaces, setNamespaces] = useState<string[]>([])
  const applyNamespaces = useMemo(
    () => (canManage ? namespaces : (asSelf?.helmWrite ?? []).filter(ns => memberAccess?.manage?.includes(ns))),
    [canManage, namespaces, asSelf, memberAccess],
  )
  const applyBlocked = !canManage && applyNamespaces.length === 0
  const [nodeMetrics, setNodeMetrics] = useState<Record<string, { cpuPct: number; memPct: number }>>({})
  // Per-pod CPU/RAM (% of the pod's node capacity), keyed `${namespace}/${name}`.
  const [podMetrics, setPodMetrics] = useState<Record<string, { cpuPct: number; memPct: number }>>({})
  // Pod count per node for the Nodes table 'pods' column, keyed by node name.
  const [podCounts, setPodCounts] = useState<Record<string, number>>({})

  // Cluster metadata + live health for header
  const [cluster, setCluster] = useState<K8sClusterRow | null>(null)
  const [liveHealth, setLiveHealth] = useState<{
    state?: K8sHealthState
    version?: string
    nodesReady?: number
    nodesTotal?: number
  } | null>(null)

  const loadMeta = useCallback(async (doRefresh: boolean) => {
    try {
      const res = await fetch(
        `/api/v1/k8s/clusters/${clusterId}${doRefresh ? '?refresh=1' : ''}`,
        { cache: 'no-store' },
      )
      if (res.ok) {
        const data = await res.json()
        if (data?.cluster) setCluster(data.cluster)
        if (data?.health) setLiveHealth(data.health)
      }
    } catch {
      /* leave existing state on network error */
    }
  }, [clusterId])

  // Fetch fresh health on mount
  useEffect(() => {
    void loadMeta(true)
  }, [loadMeta])

  // Fetch the namespace list once to populate the namespace selector
  useEffect(() => {
    let cancelled = false
    fetch(`/api/v1/k8s/clusters/${clusterId}/resources?kind=namespace`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (cancelled || !d?.items) return
        setNamespaces(
          (d.items as ResourceListItem[]).map((i) => i.name).filter(Boolean).sort((a, b) => a.localeCompare(b)),
        )
      })
      .catch(() => { /* selector falls back to All namespaces only */ })
    return () => { cancelled = true }
  }, [clusterId])

  // Per-node CPU/RAM utilization for the Nodes table progress columns
  useEffect(() => {
    if (view !== 'node') return
    let cancelled = false
    fetch(`/api/v1/k8s/clusters/${clusterId}/metrics`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: NodeMetricsResult | null) => {
        if (cancelled) return
        if (!data?.nodes) { setNodeMetrics({}); return }
        const map: Record<string, { cpuPct: number; memPct: number }> = {}
        for (const u of perNodeUtilization(data.nodes)) map[u.name] = { cpuPct: u.cpuPct, memPct: u.memPct }
        setNodeMetrics(map)
      })
      .catch(() => { if (!cancelled) setNodeMetrics({}) })
    return () => { cancelled = true }
  }, [clusterId, view, overviewTick, metricsTick])

  // Pod count per node for the Nodes table 'pods' column: list all pods once and
  // group by spec.nodeName (summary.node). Refetched on overviewTick (drain bumps it).
  useEffect(() => {
    if (view !== 'node') return
    let cancelled = false
    fetch(`/api/v1/k8s/clusters/${clusterId}/resources?kind=pod`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: { items?: ResourceListItem[]; truncated?: boolean } | null) => {
        if (cancelled) return
        // On a truncated list (>500 pods cluster-wide) the per-node counts would
        // undercount, so blank the column rather than show wrong numbers.
        if (!data?.items || data.truncated) { setPodCounts({}); return }
        const map: Record<string, number> = {}
        for (const p of data.items) {
          const node = p.summary?.['node']
          if (node) map[node] = (map[node] ?? 0) + 1
        }
        setPodCounts(map)
      })
      .catch(() => { if (!cancelled) setPodCounts({}) })
    return () => { cancelled = true }
  }, [clusterId, view, overviewTick, metricsTick])

  // Per-pod CPU/RAM utilization for the Pods table progress columns
  useEffect(() => {
    if (view !== 'pod') return
    let cancelled = false
    fetch(`/api/v1/k8s/clusters/${clusterId}/metrics?scope=pod`, { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((data: PodMetricsResult | null) => {
        if (cancelled) return
        if (!data?.pods) { setPodMetrics({}); return }
        const map: Record<string, { cpuPct: number; memPct: number }> = {}
        for (const p of data.pods) map[`${p.namespace}/${p.name}`] = { cpuPct: p.cpuPct, memPct: p.memPct }
        setPodMetrics(map)
      })
      .catch(() => { if (!cancelled) setPodMetrics({}) })
    return () => { cancelled = true }
  }, [clusterId, view, overviewTick, metricsTick])

  // Track document visibility so polling pauses when the tab is hidden
  useEffect(() => {
    const onVisibility = () => setDocHidden(document.hidden)
    document.addEventListener('visibilitychange', onVisibility)
    // Capture initial state (page may already be hidden on mount in some flows)
    setDocHidden(document.hidden)
    return () => document.removeEventListener('visibilitychange', onVisibility)
  }, [])

  const paused = yamlOpen || docHidden

  const kind = view === 'overview' ? null : (kindByApiKind(view) ?? null)
  const nsParam = kind?.scope === 'namespaced' && namespace ? namespace : undefined

  const { items, truncated, status, errorMessage, refresh } = useK8sResource(
    clusterId,
    kind?.apiKind ?? null,
    nsParam,
    { paused },
  )
  // `refresh` closes over the current view's kind, so a long-running background
  // drain must call the LATEST one (via ref) - never the one captured at confirm
  // time, which would refetch node data into whatever view the user navigated to.
  const refreshRef = useRef(refresh)
  useEffect(() => { refreshRef.current = refresh }, [refresh])

  const msg = panelMessage({ status, truncated })

  // Usage and pod counts follow the table: every METRICS_POLL_MS while it
  // shows, and at once when the nodes change (a worker joins, leaves or
  // becomes ready), instead of only when the view opens. The header count
  // (ready/total nodes) is read again on such a change too.
  const tracksUsage = view === 'node' || view === 'pod'
  useEffect(() => {
    if (!tracksUsage || paused) return
    const timer = setInterval(() => setMetricsTick(n => n + 1), METRICS_POLL_MS)
    return () => clearInterval(timer)
  }, [tracksUsage, paused])
  const nodesKey = kind?.apiKind === 'node'
    ? items.map(i => `${i.name}:${i.summary?.['ready'] ?? ''}`).sort((a, b) => a.localeCompare(b)).join(',')
    : ''
  const seenNodesKey = useRef(nodesKey)
  useEffect(() => {
    if (seenNodesKey.current === nodesKey) return
    const first = seenNodesKey.current === ''
    seenNodesKey.current = nodesKey
    if (first || !nodesKey) return
    setMetricsTick(n => n + 1)
    void loadMeta(true)
  }, [nodesKey, loadMeta])

  // For the Nodes/Pods tables, merge live CPU/RAM utilization into each row's
  // summary (nodes keyed by name; pods by namespace/name).
  let displayItems = items
  if (kind?.apiKind === 'node') {
    displayItems = items.map((it) => {
      const m = nodeMetrics[it.name]
      const pc = podCounts[it.name]
      return {
        ...it,
        summary: {
          ...it.summary,
          cpuPct: m ? String(m.cpuPct) : '',
          memPct: m ? String(m.memPct) : '',
          pods: pc != null ? String(pc) : '',
        },
      }
    })
  } else if (kind?.apiKind === 'pod') {
    displayItems = items.map((it) => {
      const m = podMetrics[`${it.namespace ?? ''}/${it.name}`]
      return {
        ...it,
        summary: {
          ...it.summary,
          cpuPct: m ? String(m.cpuPct) : '',
          memPct: m ? String(m.memPct) : '',
        },
      }
    })
  }

  // Derived header values
  const state: K8sHealthState | undefined = liveHealth?.state ?? cluster?.healthState
  const version = liveHealth?.version ?? cluster?.version ?? undefined
  const ready = liveHealth?.nodesReady ?? cluster?.healthDetail?.nodesReady
  const total = liveHealth?.nodesTotal ?? cluster?.healthDetail?.nodesTotal
  const displayName = cluster?.name ?? clusterName

  // A cluster ProxCenter deployed: its workers can be added and removed.
  const workerChange = useWorkerChange(clusterId, () => { void loadMeta(true); void refreshRef.current(); setOverviewTick(n => n + 1) }, clusterWide)
  const layout = workerChange.state?.layout ?? null
  const canChangeWorkers = canProvision && !!layout?.changeable && workerChange.state?.status === 'completed'
  const workerNames = new Set((layout?.workers ?? []).map(w => w.name))
  const [addWorkersOpen, setAddWorkersOpen] = useState(false)
  const [upgradeOpen, setUpgradeOpen] = useState(false)
  const [removeWorker, setRemoveWorker] = useState<ResourceListItem | null>(null)
  const [workerErrorHidden, setWorkerErrorHidden] = useState<string | null>(null)
  const workerState = workerChange.state && workerChange.state.error === workerErrorHidden
    ? { ...workerChange.state, error: null }
    : workerChange.state
  // During an upgrade the Kubernetes API restarts with each control plane node (for the whole
  // restart when there is only one): not a failure. The table keeps the last values read.
  const upgrading = workerChange.state?.status === 'scaling' && workerChange.state.phase === 'upgrade'
  const apiRestarting = upgrading && status === 'error'
  // The list stops polling after a few failures; the upgrade's own poll brings it back.
  useEffect(() => {
    if (apiRestarting) void refreshRef.current()
  }, [apiRestarting, workerChange.state])
  const startedWorkerChange = (added: ExpectedNode[] = []) => {
    if (added.length > 0) workerChange.expectNodes(added)
    setAddWorkersOpen(false)
    setUpgradeOpen(false)
    setRemoveWorker(null)
    void workerChange.reload()
  }

  const handleRefresh = () => {
    void loadMeta(true)
    void refresh()
    setOverviewTick(n => n + 1)
  }
  // YAML or the deployment form wrote something: the list shown and the overview read again.
  const applied = () => { void refresh(); setOverviewTick(n => n + 1) }

  // Cordon/uncordon from a table row: confirm first (the toggle is not otherwise
  // visible in the table), then a single call + refetch.
  const handleNodeCordonToggle = useCallback((item: ResourceListItem) => {
    setNodeOpError(null)
    setCordonConfirm(item)
  }, [])

  const confirmCordon = useCallback(async () => {
    const item = cordonConfirm
    setCordonConfirm(null)
    if (!item) return
    const next = item.summary?.['unschedulable'] !== 'true'
    try {
      await postNodeOp(clusterId, item.name, 'cordon', { unschedulable: next })
      // Uncordoning clears any leftover stopped/error drain indicator on the row.
      if (!next) setDrainStates((s) => { const rest = { ...s }; delete rest[item.name]; return rest })
      void refresh()
    } catch (err) {
      setNodeOpError(err instanceof Error ? err.message : String(err))
    }
  }, [cordonConfirm, clusterId, refresh])

  // Drain (from a table icon or the drawer): open the shared confirm dialog; the
  // drain itself runs in the background once confirmed.
  const handleNodeDrain = useCallback((item: ResourceListItem) => {
    setNodeOpError(null)
    setDrainDialog({ item })
  }, [])

  // Background drain runner: after confirm, keep POSTing /drain until the node is
  // empty, stalled, or errors. Progress is surfaced per-node in drainStates
  // (table row + drawer). There is no Cancel button, so the loop must self-stop:
  // fast when a real blocker (PDB / rejected eviction) has stalled it, and after
  // a generous unconditional cap otherwise (e.g. a pod stuck Terminating).
  const startDrain = useCallback(async (node: { name: string; uid: string }, force: boolean): Promise<DrainRowState['phase']> => {
    const nodeName = node.name
    if (drainingRef.current.has(nodeName)) return 'draining' // already draining this node
    drainingRef.current.add(nodeName)
    let final: DrainRowState['phase'] = 'error'
    // Kept with the node's uid: a worker added later under this name is another node.
    const put = (state: DrainRowState) => setDrainStates((s) => ({ ...s, [nodeName]: { ...state, uid: node.uid } }))
    put({ phase: 'draining' })
    let prevRemaining = Infinity
    let noProgress = 0
    try {
      for (;;) {
        const result = (await postNodeOp(clusterId, nodeName, 'drain', { force })) as DrainResult
        if (!drainAliveRef.current) return final
        put({ phase: 'draining', result })
        void refreshRef.current() // latest view's refresh (never the one captured at confirm)
        setOverviewTick((n) => n + 1) // refresh pod counts + metrics as pods leave
        if (result.done) { final = 'done'; put({ phase: 'done', result }); break }
        const rem = result.remaining.length
        noProgress = rem < prevRemaining ? 0 : noProgress + 1
        prevRemaining = rem
        // Fast-stop on a real blocker; hard-stop after ~3 min of zero progress so
        // pods stuck Terminating cannot spin forever. Gracefully terminating pods
        // (remaining shrinking) reset the counter and keep the loop going.
        const blocked = result.blockedByPdb.length > 0 || result.evictionFailures.length > 0
        if (!shouldContinueDrain(result) || (blocked && noProgress >= 3) || noProgress >= 60) {
          final = 'stopped'; put({ phase: 'stopped', result }); break
        }
        await new Promise((r) => setTimeout(r, DRAIN_BACKOFF_MS))
        if (!drainAliveRef.current) return final
      }
    } catch (err) {
      if (drainAliveRef.current) {
        put({ phase: 'error', error: err instanceof Error ? err.message : String(err) })
      }
    } finally {
      drainingRef.current.delete(nodeName)
    }
    return final
  }, [clusterId])

  // Normal row click / drawer close.
  const handleRowClick = useCallback((item: ResourceListItem) => { setSelected(item) }, [])
  const handleDrawerClose = useCallback(() => { setSelected(null) }, [])

  // The terminal and the files are greyed on the pods whose containers have no shell.
  const shellPods = useMemo(() => [...(kind?.apiKind === 'pod' ? items : []), ...(selected && podIsRunning(selected) ? [selected] : [])], [kind?.apiKind, items, selected])
  const podShells = usePodShells(clusterId, !!openPodAccess, shellPods)

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      {/* Full-width header */}
      <Stack
        direction="row"
        spacing={1}
        sx={{
          alignItems: 'center',
          flexShrink: 0,
          borderBottom: 1,
          borderColor: 'divider',
          px: 2,
          py: 1.5,
        }}
      >
        {onBack && (
          <IconButton onClick={onBack} aria-label={tc('back')} size="small" sx={{ mr: 0.5 }}>
            <i className="ri-arrow-left-line" style={{ fontSize: 18 }} />
          </IconButton>
        )}

        <Box sx={{ position: 'relative', width: 26, height: 26, flexShrink: 0 }}>
          <img src="/images/kubernetes-logo.svg" alt="Kubernetes" width={26} height={26} />
          <Box sx={{
            position: 'absolute', bottom: -1, right: -2, width: 9, height: 9,
            borderRadius: '50%', bgcolor: healthDotColor(state),
            border: '1.5px solid', borderColor: 'background.paper',
            boxShadow: state === 'healthy' ? `0 0 4px ${healthDotColor(state)}` : 'none',
          }} />
        </Box>

        <Typography variant="h6" noWrap sx={{ flexShrink: 1, minWidth: 0 }}>
          {displayName}
        </Typography>

        {(version || typeof total === 'number') && (
          <Typography variant="caption" sx={{ color: 'text.secondary', flexShrink: 0 }}>
            {[
              version,
              typeof total === 'number' ? `${ready ?? 0}/${total} nodes` : undefined,
            ]
              .filter(Boolean)
              .join(' · ')}
          </Typography>
        )}

        {/* Push namespace + refresh to the right */}
        <Box sx={{ flex: 1 }} />

        {(kind?.scope === 'namespaced' || view === 'custom' || view === 'applications' || view === 'topology' || view === 'helm' || view === 'gitops' || view === 'vulnerabilities' || view === 'policies' || view === 'costs' || view === 'traffic') && (
          <Select
            size="small"
            value={namespace}
            displayEmpty
            onChange={e => setNamespace(e.target.value)}
            renderValue={(val) => (val ? (val as string) : t('allNamespaces'))}
            sx={{ minWidth: 200 }}
          >
            <MenuItem value="">{t('allNamespaces')}</MenuItem>
            {namespaces.map((ns) => (
              <MenuItem key={ns} value={ns}>{ns}</MenuItem>
            ))}
          </Select>
        )}

        {(canManage || asSelf?.console) && (
          <Tooltip title={t('kubectlConsole')}>
            {/* The window is titled with the cluster's name: offered once it is read. */}
            <span>
              {/* A project member's default namespace is one of its own: "default" is not. */}
              <IconButton size="small" disabled={!displayName} onClick={() => displayName && openConsole(kubectlTarget(clusterId, displayName, namespace || memberAccess?.view?.[0] || undefined))} aria-label={t('kubectlConsole')}>
                <i className="ri-terminal-box-line" style={{ fontSize: 18 }} />
              </IconButton>
            </span>
          </Tooltip>
        )}
        <Tooltip title={t('userAccess')}>
          {/* The dialog is titled with the cluster's name: offered once it is read. */}
          <span>
            <IconButton size="small" disabled={!displayName} onClick={() => setUserAccessOpen(true)} aria-label={t('userAccess')}>
              <i className="ri-key-2-line" style={{ fontSize: 18 }} />
            </IconButton>
          </span>
        </Tooltip>
        {userAccessOpen && displayName && (
          <UserAccessDialog
            clusterId={clusterId} clusterName={displayName} onClose={() => setUserAccessOpen(false)}
            onOpenSessions={canManage ? () => { setUserAccessOpen(false); setView('kubectl') } : undefined}
          />
        )}
        {/* In the Deployments view the same action has its own labelled button, further right. */}
        {mayApply && (applyBlocked || view !== 'deployment') && (
          <Tooltip title={applyBlocked ? t('memberApplyOff') : t('deployApp')}>
            {/* Shown greyed to a member who only reads, with the reason: the span carries the tooltip of a disabled button. */}
            <span>
              <IconButton size="small" disabled={applyBlocked} onClick={() => setDeployForm({})} aria-label={t('deployApp')}>
                <i className="ri-rocket-2-line" style={{ fontSize: 18 }} />
              </IconButton>
            </span>
          </Tooltip>
        )}
        {mayApply && (
          <Tooltip title={applyBlocked ? t('memberApplyOff') : t('importYaml')}>
            <span>
              <IconButton size="small" disabled={applyBlocked} onClick={() => setImportYamlOpen(true)} aria-label={t('importYaml')}>
                <i className="ri-file-upload-line" style={{ fontSize: 18 }} />
              </IconButton>
            </span>
          </Tooltip>
        )}
        {importYamlOpen && (
          <YamlApplyDialog
            clusterId={clusterId}
            // A project member imports into one of the namespaces it writes in, never "default".
            namespace={namespace || (memberMode ? applyNamespaces[0] ?? '' : '')}
            onClose={() => setImportYamlOpen(false)}
            onApplied={applied}
          />
        )}
        {deployForm && (
          <DeployAppDialog
            clusterId={clusterId}
            namespaces={applyNamespaces}
            namespace={namespace || undefined}
            edit={deployForm.edit}
            memberLimited={!canManage}
            onClose={() => setDeployForm(null)}
            onApplied={applied}
            onOpenYaml={(text, loaded) => { setFormYaml({ text, loaded, edit: deployForm.edit }); setDeployForm(null) }}
          />
        )}
        {formYaml && (
          <YamlApplyDialog
            clusterId={clusterId}
            edit={formYaml.edit ? { kind: 'deployment', ...formYaml.edit } : undefined}
            namespace={namespace || applyNamespaces[0] || ''}
            initial={{ text: formYaml.text, loaded: formYaml.loaded }}
            onClose={() => setFormYaml(null)}
            onApplied={applied}
          />
        )}

        {view === 'deployment' && mayApply && !applyBlocked && (
          <Button size="small" variant="outlined" startIcon={<i className="ri-rocket-2-line" />} onClick={() => setDeployForm({})}>
            {t('deployApp')}
          </Button>
        )}

        {view === 'namespace' && (canManage || ownerProjects.length > 0) && (
          <Button size="small" variant="outlined" startIcon={<i className="ri-add-line" />} onClick={() => setCreateNamespaceOpen(true)}>
            {tNamespaces('create')}
          </Button>
        )}

        {view === 'serviceaccount' && canManage && (
          <ClusterPullSecretButton cluster={{ id: clusterId, name: displayName ?? '' }} namespace={namespace} />
        )}

        {view === 'node' && canChangeWorkers && (
          <Button size="small" variant="outlined" startIcon={<i className="ri-add-line" />} onClick={() => setAddWorkersOpen(true)}>
            {tWorkers('addButton')}
          </Button>
        )}
        {view === 'node' && canChangeWorkers && (
          <Tooltip title={layout?.upgradable ? '' : tUpgrade('unsupported')}>
            <span>
              <Button size="small" variant="outlined" disabled={!layout?.upgradable} startIcon={<i className="ri-arrow-up-circle-line" />} onClick={() => setUpgradeOpen(true)}>
                {tUpgrade('button')}
              </Button>
            </span>
          </Tooltip>
        )}

        <IconButton onClick={handleRefresh} aria-label={t('refresh')} size="small">
          <i className="ri-refresh-line" style={{ fontSize: 18 }} />
        </IconButton>
      </Stack>

      {/* Body row: kind-nav + content */}
      <Box sx={{ display: 'flex', flex: 1, minHeight: 0 }}>
        <ExplorerNav
          view={view}
          onPick={id => { setView(id); setSelected(null); setAccessSubject(undefined) }}
          top={memberMode ? [
            { id: 'projects', label: tProjects('title'), icon: <i className={PROJECTS_ICON} style={{ fontSize: 17 }} /> },
            { id: 'helm', label: tHelm('title'), icon: <i className={HELM_ICON} style={{ fontSize: 16 }} /> },
            { id: 'policies', label: tPolicies('title'), icon: <i className={POLICIES_ICON} style={{ fontSize: 17 }} /> },
          ] : [
            { id: 'overview', label: t('overview.title'), icon: <i className={OVERVIEW_ICON} style={{ fontSize: 17 }} /> },
            { id: 'applications', label: tApps('title'), icon: <i className={APPLICATIONS_ICON} style={{ fontSize: 17 }} /> },
            { id: 'topology', label: t('topology.title'), icon: <i className="ri-git-branch-line" style={{ fontSize: 17 }} /> },
            { id: 'access', label: tAccess('title'), icon: <i className={ACCESS_ICON} style={{ fontSize: 17 }} /> },
            ...(canManage ? [{ id: 'kubectl', label: t('kubectlSessions'), icon: <i className={RELAY_SESSIONS_ICON} style={{ fontSize: 17 }} /> }] : []),
            { id: 'projects', label: tProjects('title'), icon: <i className={PROJECTS_ICON} style={{ fontSize: 17 }} /> },
            { id: 'history', label: tHistory('title'), icon: <i className="ri-time-line" style={{ fontSize: 17 }} /> },
            ...(canSeeBackups ? [{ id: 'backups', label: tBackups('nav'), icon: <i className={BACKUPS_ICON} style={{ fontSize: 17 }} /> }] : []),
            { id: 'helm', label: tHelm('title'), icon: <i className={HELM_ICON} style={{ fontSize: 16 }} /> },
            { id: 'gitops', label: tGitOps('title'), icon: <i className={GITOPS_ICON} style={{ fontSize: 17 }} /> },
            ...(integrations.trivy ? [{ id: 'vulnerabilities', label: tVuln('title'), icon: <i className={VULN_ICON} style={{ fontSize: 17 }} /> }] : []),
            { id: 'policies', label: tPolicies('title'), icon: <i className={POLICIES_ICON} style={{ fontSize: 17 }} /> },
            ...(integrations.traffic ? [{ id: 'traffic', label: tTraffic('title'), icon: <i className={TRAFFIC_ICON} style={{ fontSize: 17 }} /> }] : []),
            ...(integrations.opencost ? [{ id: 'costs', label: tCosts('title'), icon: <i className={COSTS_ICON} style={{ fontSize: 17 }} /> }] : []),
            ...(canAudit ? [{ id: 'audit', label: tExplorerAudit('nav'), icon: <i className="ri-shield-check-line" style={{ fontSize: 17 }} />, href: `/security/compliance?cluster=${encodeURIComponent(clusterId)}` }] : []),
          ]}
          groups={[
            ...NAV_GROUPS.map(g => ({
              id: g.group,
              title: t(`group.${g.group}`),
              entries: g.kinds.filter(k => !memberMode || memberView(k)).map(k => ({
                id: k,
                label: t(`kind.${k}`),
                icon: <KindIcon icon={kindByApiKind(k)?.icon ?? 'ri-circle-line'} iconImg={kindByApiKind(k)?.iconImg} size={16} />,
              })),
            })).filter(g => g.entries.length > 0),
            ...(memberMode ? [] : [{ id: 'extensions', title: t('group.extensions'), entries: [{ id: 'custom', label: t('kind.custom'), icon: <KindIcon icon={CUSTOM_ICON} size={16} /> }] }]),
          ]}
        />

        {/* Main content */}
        <Box sx={{ flex: 1, p: view === 'topology' ? 0 : 2, overflow: view === 'topology' || view === 'traffic' || view === 'applications' ? 'hidden' : 'auto', minWidth: 0, display: 'flex', flexDirection: 'column' }}>
          {/* Overview */}
          {view === 'overview' && (
            <ClusterOverview
              clusterId={clusterId}
              refreshTick={overviewTick}
              canManage={canManage}
              onOpenResource={(k, item) => { setView(k); setSelected(item) }}
              onOpenNamespacePods={ns => { setNamespace(ns); setSelected(null); setView('pod') }}
            />
          )}

          {view === 'applications' && (
            <ApplicationsView
              clusterId={clusterId}
              namespace={namespace}
              refreshTick={overviewTick}
              onOpenResource={(k, item) => { setView(k); setSelected(item) }}
              onOpenView={(v, ns) => { setNamespace(ns); setSelected(null); setView(v) }}
            />
          )}

          {view === 'projects' && (
            <ProjectsView
              clusterId={clusterId}
              state={projects}
              namespaces={namespaces}
              canAdmin={canManage}
              canAssign={canAssign && canManage}
              onOpenNamespace={ns => {
                setView('namespace')
                setSelected({ kind: 'namespace', name: ns, namespace: undefined, uid: '', createdAt: '', summary: {} })
              }}
            />
          )}

          {view === 'kubectl' && canManage && <RelaySessionsView clusterId={clusterId} />}

          {view === 'history' && (
            <HistoryView
              clusterId={clusterId}
              namespace={namespace || undefined}
              refreshTick={overviewTick}
              onOpenResource={(k, item) => { setView(k); setSelected(item) }}
            />
          )}

          {view === 'backups' && canSeeBackups && <BackupsView clusterId={clusterId} clusterName={displayName ?? ''} refreshTick={overviewTick} canManageStorage={canManageStorage} />}

          {view === 'helm' && (
            <HelmView
              clusterId={clusterId}
              namespace={namespace}
              refreshTick={overviewTick}
              canManage={canManage}
              writeNamespaces={helmWrite}
              canBrowseCatalog={clusterWide || (helmWrite?.length ?? 0) > 0}
              onOpenInfra={() => { setView('overview'); setSelected(null) }}
            />
          )}

          {view === 'custom' && <CustomResourcesView clusterId={clusterId} namespace={namespace} canManage={canManage} />}

          {view === 'gitops' && (
            <GitOpsView clusterId={clusterId} namespace={namespace} refreshTick={overviewTick} canManage={canManage} />
          )}

          {view === 'vulnerabilities' && integrations.trivy && (
            <VulnerabilitiesView clusterId={clusterId} namespace={namespace} refreshTick={overviewTick} />
          )}

          {view === 'policies' && (
            <PoliciesView
              clusterId={clusterId}
              namespace={namespace}
              clusterWide={clusterWide}
              kyverno={!!integrations.kyverno}
              namespaces={namespaces}
              refreshTick={overviewTick}
              onOpenResource={(k, item) => { setView(k); setSelected(item) }}
            />
          )}

          {view === 'traffic' && integrations.traffic && (
            <TrafficView clusterId={clusterId} namespace={namespace} refreshTick={overviewTick} canManage={canManage} />
          )}

          {view === 'costs' && integrations.opencost && (
            <CostsView clusterId={clusterId} namespace={namespace} refreshTick={overviewTick} canManage={canManage} />
          )}

          {/* Topology - full height canvas */}
          {view === 'topology' && (
            <K8sTopologyView
              clusterId={clusterId}
              namespace={namespace}
              refreshTick={overviewTick}
            />
          )}

          {view === 'access' && (
            <AccessView
              clusterId={clusterId}
              initialSubject={accessSubject}
              refreshTick={overviewTick}
              onOpenRole={role => {
                const k = role.kind === 'Role' ? 'role' : 'clusterrole'
                setView(k)
                setSelected({ kind: k, name: role.name, namespace: role.namespace, uid: '', createdAt: '', summary: {} })
              }}
            />
          )}

          {/* Resource view */}
          {kind && (
            <>
              {apiRestarting ? (
                <Alert severity="info" sx={{ mb: 1 }} data-testid="api-restarting">
                  {workerChange.state?.upgrade?.current
                    ? t('msg.apiRestartingNode', { node: workerChange.state.upgrade.current })
                    : t('msg.apiRestarting')}
                </Alert>
              ) : msg && (
                <Alert severity={msg.tone} sx={{ mb: 1 }}>
                  {t(`msg.${msg.key}`)}
                  {errorMessage ? ` ${errorMessage}` : ''}
                </Alert>
              )}

              {status === 'loading' && <K8sLoading label={t('loading')} />}

              {status === 'ok' && items.length === 0 && (
                <Typography variant="body2" sx={{ color: 'text.secondary' }}>
                  {t('empty')}
                </Typography>
              )}

              {nodeOpError && (
                <Alert severity="error" sx={{ mb: 1 }} onClose={() => setNodeOpError(null)}>{nodeOpError}</Alert>
              )}
              {workloadNotice && (
                <Alert severity="success" sx={{ mb: 1 }} onClose={() => setWorkloadNotice(null)}>{workloadNotice}</Alert>
              )}
              {namespaceNotice && view === 'namespace' && (
                <Alert severity={namespaceNotice.severity} sx={{ mb: 1 }} onClose={() => setNamespaceNotice(null)}>{namespaceNotice.text}</Alert>
              )}

              {view === 'node' && (
                <WorkerChangeBanner state={workerState} onDismissError={() => setWorkerErrorHidden(workerChange.state?.error ?? null)} />
              )}
              {workerChange.csiCommands && (
                <Alert severity="warning" sx={{ mb: 1 }} onClose={workerChange.dismissCsiCommands}>
                  <Typography variant="body2" sx={{ mb: 1 }}>{tInfra('syncCommands')}</Typography>
                  <CommandsBlock commands={workerChange.csiCommands} />
                </Alert>
              )}

              {(status === 'ok' || apiRestarting) && items.length > 0 && (
                <ResourceTable
                  key={kind.apiKind}
                  kind={kind}
                  // Workers being added show at once, waiting, until Kubernetes lists them.
                  items={kind.apiKind === 'node' && workerChange.pending.length > 0 ? [...displayItems, ...pendingRows(workerChange.pending, items)] : displayItems}
                  onRowClick={handleRowClick}
                  canManage={canManage || (manageInProject && kind.scope === 'namespaced')}
                  drainStates={drainStates}
                  upgradingNode={workerChange.state?.status === 'scaling' ? workerChange.state.upgrade?.current ?? null : null}
                  onCordonToggle={handleNodeCordonToggle}
                  onDrain={handleNodeDrain}
                  removableNodes={canChangeWorkers ? workerNames : undefined}
                  onRemoveNode={item => setRemoveWorker(item)}
                  onWorkloadAction={(action, item) => { setWorkloadNotice(null); setWorkloadDialog({ action, item }) }}
                  onPodAccess={openPodAccess}
                  podShells={podShells}
                />
              )}

              {addWorkersOpen && layout && (
                <AddWorkersDialog
                  clusterId={clusterId}
                  clusterName={displayName ?? ''}
                  layout={layout}
                  onClose={() => setAddWorkersOpen(false)}
                  onStarted={startedWorkerChange}
                />
              )}
              {upgradeOpen && layout && (
                <UpgradeDialog
                  clusterId={clusterId}
                  clusterName={displayName ?? ''}
                  layout={layout}
                  onClose={() => setUpgradeOpen(false)}
                  onStarted={startedWorkerChange}
                />
              )}
              {removeWorker && (
                <RemoveWorkerDialog
                  clusterId={clusterId}
                  nodeName={removeWorker.name}
                  drain={() => startDrain(removeWorker, false)}
                  onClose={() => setRemoveWorker(null)}
                  onStarted={startedWorkerChange}
                />
              )}

              {workloadDialog && (
                <WorkloadActionDialog
                  clusterId={clusterId}
                  action={workloadDialog.action}
                  item={workloadDialog.item}
                  onClose={() => setWorkloadDialog(null)}
                  onDone={(message) => {
                    // A deleted resource is gone: its drawer closes.
                    const gone = workloadDialog.item
                    if (workloadDialog.action === 'delete' && selected?.name === gone.name && selected?.namespace === gone.namespace) setSelected(null)
                    setWorkloadDialog(null)
                    setWorkloadNotice(message)
                    void refresh()
                    setOverviewTick(n => n + 1)
                  }}
                />
              )}

              <ResourceDrawer
                clusterId={clusterId}
                kind={kind}
                item={selected}
                canManage={canManage || (manageInProject && kind.scope === 'namespaced')}
                canApply={canManage || (!!selected?.namespace && applyNamespaces.includes(selected.namespace))}
                onEditForm={it => { if (it.namespace) setDeployForm({ edit: { namespace: it.namespace, name: it.name } }) }}
                canDeleteNamespace={canManage || (!!selected && ownerNamespaces.has(selected.name))}
                drainState={selected ? drainStateOf(drainStates, selected) : undefined}
                onNodeMutated={refresh}
                onOpenDrainDialog={() => { if (selected) handleNodeDrain(selected) }}
                onClose={handleDrawerClose}
                onYamlOpenChange={setYamlOpen}
                compareCandidates={items}
                onPodAccess={openPodAccess}
                podShells={podShells}
                onWorkloadAction={(action, it) => { setWorkloadNotice(null); setWorkloadDialog({ action, item: it }) }}
                onOpenRelated={(k, it) => { setView(k); setSelected(it) }}
                onOpenAccess={key => { setSelected(null); setAccessSubject(key); setView('access') }}
                onOpenHelm={() => { setSelected(null); setView('helm') }}
                onOpenView={(v, ns) => { setNamespace(ns); setSelected(null); setView(v) }}
                portForward={displayName && relayEnabled !== null ? { clusterName: displayName, relayEnabled, onOpenUserAccess: () => setUserAccessOpen(true) } : undefined}
                onNamespaceChanged={refresh}
                onNamespaceDeleted={() => {
                  if (selected) setNamespaceNotice({ severity: 'success', text: tNamespaces('deleted', { name: selected.name }) })
                  setSelected(null)
                  void refresh()
                  projects.reload()
                }}
              />

              {createNamespaceOpen && (
                <NamespaceDialog
                  clusterId={clusterId}
                  projects={canManage ? projects.projects : ownerProjects}
                  ownerOnly={!canManage}
                  onClose={() => setCreateNamespaceOpen(false)}
                  onSaved={(name, quotaError) => {
                    setCreateNamespaceOpen(false)
                    setNamespaceNotice(quotaError
                      ? { severity: 'warning', text: tNamespaces('quotaFailed', { error: quotaError }) }
                      : { severity: 'success', text: tNamespaces('created', { name }) })
                    void refresh()
                    projects.reload()
                    setSelected({ kind: 'namespace', name, namespace: undefined, uid: '', createdAt: '', summary: {} })
                  }}
                />
              )}

              {podAccess?.mode === 'terminal' && (
                <PodTerminalDialog clusterId={clusterId} pod={podAccess.item} shells={podShells} onClose={() => setPodAccess(null)} />
              )}
              {podAccess?.mode === 'files' && (
                <PodFilesDialog clusterId={clusterId} pod={podAccess.item} shells={podShells} onClose={() => setPodAccess(null)} />
              )}

              {drainDialog && (
                <NodeDrainDialog
                  clusterId={clusterId}
                  nodeName={drainDialog.item.name}
                  controlPlane={(drainDialog.item.summary?.['roles'] ?? '').split(',').map((r) => r.trim()).some((r) => r === 'control-plane' || r === 'master')}
                  lastReadyNode={(() => {
                    const readySched = items.filter((n) => n.summary?.['ready'] === 'True' && n.summary?.['unschedulable'] !== 'true')
                    return readySched.length === 1 && readySched[0].name === drainDialog.item.name
                  })()}
                  onConfirm={(force) => { void startDrain(drainDialog.item, force); setDrainDialog(null) }}
                  onClose={() => setDrainDialog(null)}
                />
              )}

              <Dialog open={!!cordonConfirm} onClose={() => setCordonConfirm(null)} maxWidth="xs" fullWidth>
                <DialogTitle>
                  {cordonConfirm && (cordonConfirm.summary?.['unschedulable'] === 'true'
                    ? tNodeOps('confirmUncordonTitle', { node: cordonConfirm.name })
                    : tNodeOps('confirmCordonTitle', { node: cordonConfirm.name }))}
                </DialogTitle>
                <DialogActions>
                  <Button onClick={() => setCordonConfirm(null)}>{tNodeOps('cancel')}</Button>
                  <Button variant="contained" onClick={confirmCordon}>
                    {cordonConfirm?.summary?.['unschedulable'] === 'true' ? tNodeOps('uncordon') : tNodeOps('cordon')}
                  </Button>
                </DialogActions>
              </Dialog>
            </>
          )}
        </Box>
      </Box>
    </Box>
  )
}
