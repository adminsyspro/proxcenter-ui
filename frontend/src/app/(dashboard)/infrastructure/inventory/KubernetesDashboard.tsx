'use client'

import { useEffect, useState, useCallback, useMemo, useRef } from 'react'
import { Box, Typography, Stack, Button, IconButton, Alert, Snackbar, Tabs, Tab } from '@mui/material'
import { useTranslations } from 'next-intl'
import { useRBAC } from '@/contexts/RBACContext'
import { useLicense, Features } from '@/contexts/LicenseContext'
import { clusterUtilization, type ClusterUtil } from '@/lib/k8s/metrics'
import { isIntegrating } from '@/lib/k8s/clusterHealthStatus'
import type { NodeMetricsResult, ListResourcesResult } from '@/lib/k8s/types'
import type { InventorySelection } from './types'
import ClusterCard, { type K8sClusterRow } from './k8s/ClusterCard'
import ImportClusterDialog from './k8s/ImportClusterDialog'
import KubernetesDeployWizard from '@/components/k8s/KubernetesDeployWizard'
import RegistriesPanel from './k8s/registries/RegistriesPanel'
import PageBackdrop from './k8s/PageBackdrop'
import DeleteClusterDialog from './k8s/DeleteClusterDialog'
import { FleetProblems } from './k8s/fleet/FleetProblems'
import { FleetSearch } from './k8s/fleet/FleetSearch'
import { useFleet } from './k8s/fleet/useFleet'
import { FleetOverviewPanel } from './k8s/fleet/FleetOverview'
import { fleetOverview, podPhases, type PodPhases } from '@/lib/k8s/fleetOverview'
import type { FleetObject, FleetProblem } from '@/lib/k8s/fleet'
import type { RegistryPublic } from '@/lib/k8s/registries/types'
import { useTenant } from '@/contexts/TenantContext'
import K8sNodeQuotaBanner from '@/components/k8s/license/K8sNodeQuotaBanner'
import { useK8sNodeQuota } from '@/components/k8s/license/useK8sNodeQuota'

const AddIcon = () => <i className="ri-add-line" style={{ fontSize: 18 }} />
const RocketIcon = () => <i className="ri-rocket-2-line" style={{ fontSize: 18 }} />

type Enrichment = { util: ClusterUtil | null; pods: { count: number; truncated: boolean; phases: PodPhases } | null }

function isReachable(state?: K8sClusterRow['healthState']): boolean {
  return state === 'healthy' || state === 'degraded' || state === 'stale'
}

async function fetchRegistries(): Promise<RegistryPublic[]> {
  const res = await fetch('/api/v1/k8s/registries', { cache: 'no-store' }).catch(() => null)
  const body = await res?.json().catch(() => null)
  return res?.ok && Array.isArray(body?.registries) ? body.registries : []
}

// Calls the parent's refresh callback; a rejected promise from it is ignored
// so it never surfaces as an unhandled rejection.
function notifyChanged(cb?: () => void | Promise<void>): void {
  Promise.resolve(cb?.()).catch(() => {})
}

type Props = {
  onClusterClick?: (sel: InventorySelection) => void
  /** Notifies the parent that the cluster list changed (create/import/delete) so it can refresh the inventory tree. */
  onClustersChanged?: () => void | Promise<void>
}

export default function KubernetesDashboard({ onClusterClick, onClustersChanged }: Props) {
  const t = useTranslations()
  const { hasPermission, hasPermissionOn } = useRBAC()
  // The connection names on the cards: read with connection.view.
  const canReadConnections = hasPermission('connection.view')
  // Adding a cluster and managing the registries are tenant-wide: a global
  // grant. Deleting a cluster or taking its kubeconfig: k8s.manage on it,
  // which a role scoped to that cluster gives.
  const canManage = hasPermissionOn('k8s.manage', 'k8sTenant', 'tenant')
  const canManageCluster = (id: string) => hasPermissionOn('k8s.manage', 'k8sCluster', id)
  // Deploying a cluster creates VMs: its own permission, held globally, on top of the feature.
  const { hasFeature } = useLicense()
  const canProvision = hasFeature(Features.KUBERNETES) && hasPermissionOn('k8s.provision', 'k8sTenant', 'tenant')
  // The K8S add-on usage (nodes in use against the nodes licensed): a banner
  // from 80 %; a tenant reads no figure, only that the licence is full.
  // Raising the quantity is the provider's, in the license settings.
  const { figures: quota, full: quotaFull, reload: reloadQuota } = useK8sNodeQuota(hasFeature(Features.KUBERNETES))
  const { isProvider } = useTenant()
  const canRaiseQuota = isProvider && hasPermission('admin.settings')
  const [clusters, setClusters] = useState<K8sClusterRow[]>([])
  const [connectionNames, setConnectionNames] = useState<Record<string, string>>({})
  const [enrichment, setEnrichment] = useState<Record<string, Enrichment>>({})
  const [importOpen, setImportOpen] = useState(false)
  const [deployOpen, setDeployOpen] = useState(false)
  // The cluster being removed, kept as it was: once removed it leaves the list,
  // and the dialog still shows what was left behind.
  const [deleteTarget, setDeleteTarget] = useState<K8sClusterRow | null>(null)
  const [downloadError, setDownloadError] = useState<string | null>(null)
  const [rechecking, setRechecking] = useState<Set<string>>(new Set())
  const [tab, setTab] = useState<'overview' | 'clusters' | 'problems' | 'registries'>('overview')
  const [registries, setRegistries] = useState<RegistryPublic[] | null>(null)
  const [registryAddOpen, setRegistryAddOpen] = useState(false)
  // The clusters the caller reads as a whole (not only a project's namespaces):
  // a string, so the effects below run again only when the set changes.
  const wideIds = useMemo(
    () => clusters.filter(c => hasPermissionOn('k8s.view', 'k8sCluster', c.id)).map(c => c.id).join(','),
    [clusters, hasPermissionOn],
  )

  // The registries are the tenant's, offered for the pull secrets of a whole
  // cluster: not for a project member, who works in namespaces only.
  const canReadRegistries = hasPermissionOn('k8s.view', 'k8sTenant', 'tenant') || wideIds !== ''
  // Ref mirror of `rechecking` so recheck() can dedupe re-entrant calls
  // (auto-probe + manual click on the same id) without a stale closure.
  const recheckingRef = useRef<Set<string>>(new Set())
  // Ids already auto-probed this mount: each never-checked cluster is probed
  // at most once on load (not on every re-render or list refresh).
  const autoProbed = useRef<Set<string>>(new Set())

  const clusterChoices = useMemo(() => clusters.map(c => ({ id: c.id, name: c.name })), [clusters])

  // What the orchestrator's sweep found on every cluster: the Problems tab and each card's counter.
  const fleet = useFleet(clusters.length > 0)
  const problemsOf = useMemo(() => new Map((fleet.summary ?? []).map(s => [s.clusterId, { critical: s.critical, warning: s.warning }])), [fleet.summary])
  // A problem or a search result opens its cluster on the object, in its side panel; the cluster
  // itself and its certificates open the cluster's overview.
  const openObject = useCallback((o: { clusterId: string; kind: string; name: string; namespace?: string; uid?: string }) => {
    if (o.kind === 'cluster' || o.kind === 'cert') {
      onClusterClick?.({ type: 'kubernetes-cluster', id: o.clusterId })
      return
    }
    onClusterClick?.({
      type: 'kubernetes-cluster', id: o.clusterId, view: o.kind,
      item: { kind: o.kind, name: o.name, namespace: o.namespace, uid: o.uid ?? '', createdAt: '', summary: {} },
    })
  }, [onClusterClick])

  // The overview: built from what the page already reads, no call of its own.
  const overview = useMemo(() => fleetOverview({
    clusters,
    util: Object.fromEntries(Object.entries(enrichment).map(([id, e]) => [id, e.util])),
    pods: Object.fromEntries(Object.entries(enrichment).map(([id, e]) => [id, e.pods?.phases ?? null])),
    problems: fleet.problems,
    connectionNames,
  }), [clusters, enrichment, fleet.problems, connectionNames])

  // The tenant's registries: their count on the tab, their rows in the panel.
  const loadRegistries = useCallback(async () => setRegistries(await fetchRegistries()), [])

  useEffect(() => {
    if (!canReadRegistries) return
    let live = true
    void fetchRegistries().then(list => { if (live) setRegistries(list) })
    return () => { live = false }
  }, [canReadRegistries])

  const load = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/k8s/clusters', { cache: 'no-store' })
      if (res.ok) {
        const data = await res.json()
        setClusters(Array.isArray(data?.clusters) ? data.clusters : [])
      }
    } catch {
      /* network error: leave the existing list untouched */
    }
    if (canReadConnections) try {
      const res = await fetch('/api/v1/connections', { cache: 'no-store' })
      if (res.ok) {
        const data = await res.json()
        const list: any[] = Array.isArray(data) ? data : (data?.data ?? data?.connections ?? [])
        const map: Record<string, string> = {}
        for (const c of list) { if (c?.id && c?.name) map[c.id] = c.name }
        setConnectionNames(map)
      }
    } catch {
      /* network error: chip falls back to the raw connection id */
    }
  }, [canReadConnections])

  useEffect(() => {
    void load()
  }, [load])

  // On-demand health probe: GET ?refresh=1 runs a live check server-side and
  // returns the updated row, which is merged back into the list (this is what
  // flips a card from the "integrating" loader to its real state).
  const recheck = useCallback(async (id: string) => {
    if (recheckingRef.current.has(id)) return
    recheckingRef.current.add(id)
    setRechecking(prev => {
      const next = new Set(prev)
      next.add(id)
      return next
    })
    try {
      const res = await fetch(`/api/v1/k8s/clusters/${id}?refresh=1`, { cache: 'no-store' })
      if (res.ok) {
        const data = await res.json()
        const updated = data?.cluster
        if (updated?.id) {
          setClusters(prev => prev.map(c => (c.id === updated.id ? { ...c, ...updated } : c)))
        }
      }
    } catch {
      /* network error: keep the current row; the loader clears below */
    } finally {
      recheckingRef.current.delete(id)
      setRechecking(prev => {
        const next = new Set(prev)
        next.delete(id)
        return next
      })
    }
  }, [])

  // Auto-probe never-checked ("integrating") clusters after load so they
  // resolve to their real state on their own. Sequential on purpose: avoids
  // a request burst when several clusters were just deployed. Runs once per
  // id per mount (autoProbed guard), not on a timer.
  useEffect(() => {
    const pending = clusters.filter(c => isIntegrating(c) && !autoProbed.current.has(c.id))
    if (pending.length === 0) return
    for (const c of pending) autoProbed.current.add(c.id)
    void (async () => {
      for (const c of pending) {
        await recheck(c.id)
      }
    })()
  }, [clusters, recheck])

  // Fetch the cluster's kubeconfig (rebuilt server-side from the stored
  // credential) and trigger a browser download. Available for any cluster the
  // user can manage, deployed or imported.
  const handleDownloadKubeconfig = useCallback(async (id: string) => {
    try {
      const res = await fetch(`/api/v1/k8s/clusters/${id}/kubeconfig`)
      const body = await res.json().catch(() => null)
      if (!res.ok || !body?.kubeconfig) {
        setDownloadError(t('common.error'))
        return
      }
      const blob = new Blob([body.kubeconfig], { type: 'text/yaml' })
      const url = URL.createObjectURL(blob)
      const a = document.createElement('a')
      a.href = url
      a.download = `${body.name || 'cluster'}.kubeconfig`
      a.click()
      URL.revokeObjectURL(url)
    } catch {
      setDownloadError(t('common.error'))
    }
  }, [t])

  // Enrich reachable clusters with live pods + CPU/RAM (one fetch pair per
  // cluster). Feeds each card's indicators.
  useEffect(() => {
    const wide = new Set(wideIds.split(','))
    const ids = clusters.filter(c => isReachable(c.healthState)).map(c => c.id)
    if (ids.length === 0) {
      setEnrichment({})
      return
    }
    const ac = new AbortController()
    void (async () => {
      const entries = await Promise.all(
        ids.map(async (id): Promise<[string, Enrichment]> => {
          let util: ClusterUtil | null = null
          let pods: Enrichment['pods'] = null
          try {
            // The nodes' usage reads the whole cluster: a project member, who
            // only sees its namespaces, gets the pod count alone.
            const [mRes, pRes] = await Promise.all([
              wide.has(id) ? fetch(`/api/v1/k8s/clusters/${id}/metrics`, { signal: ac.signal }) : null,
              fetch(`/api/v1/k8s/clusters/${id}/resources?kind=pod`, { signal: ac.signal }),
            ])
            if (mRes?.ok) {
              const m = (await mRes.json()) as NodeMetricsResult
              if (!m.errorCode && m.nodes?.length) util = clusterUtilization(m.nodes)
            }
            if (pRes.ok) {
              const p = (await pRes.json()) as ListResourcesResult
              if (!p.errorCode) pods = { count: p.items?.length ?? 0, truncated: !!p.truncated, phases: podPhases(p.items ?? []) }
            }
          } catch {
            /* ignore: cluster stays on its DB-backed health */
          }
          return [id, { util, pods }]
        }),
      )
      if (ac.signal.aborted) return
      setEnrichment(Object.fromEntries(entries))
    })()
    return () => ac.abort()
  }, [clusters, wideIds])

  return (
    <Box sx={{ height: '100%', display: 'flex', flexDirection: 'column' }}>
      <K8sNodeQuotaBanner figures={quota} full={quotaFull} canRaise={canRaiseQuota} />
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1.5, borderBottom: 1, borderColor: 'divider' }}>
        <Tabs
          value={tab} onChange={(_e, v) => setTab(v)}
          // A narrow panel scrolls the tabs rather than cutting the last ones off.
          variant="scrollable" scrollButtons="auto"
          sx={{ flex: 1, minWidth: 0, minHeight: 38, '& .MuiTabs-scrollButtons.Mui-disabled': { opacity: 0.3 }, '& .MuiTab-root': { minHeight: 38, py: 0.5, textTransform: 'none', gap: 0.75 }, '& .MuiTab-icon': { fontSize: 16, m: '0 !important' } }}
        >
          <Tab value="overview" iconPosition="start" icon={<i className="ri-dashboard-3-line" />} label={t('kubernetes.fleet.overview.tab')} />
          <Tab value="clusters" iconPosition="start" icon={<img src="/images/kubernetes-logo.svg" alt="" width={16} height={16} />} label={t('kubernetes.registries.tabs.clusters', { count: clusters.length })} />
          <Tab value="problems" iconPosition="start" icon={<i className="ri-error-warning-line" />} label={t('kubernetes.fleet.tabProblems', { count: fleet.problems?.length ?? 0 })} />
          {canReadRegistries && <Tab value="registries" iconPosition="start" icon={<i className="ri-archive-stack-line" />} label={t('kubernetes.registries.tabs.registries', { count: registries?.length ?? 0 })} />}
        </Tabs>
        {tab === 'clusters' && clusters.length > 0 && canManage && (
          <IconButton
            size="small"
            color="primary"
            onClick={() => setImportOpen(true)}
            title={t('kubernetes.addCluster')}
            aria-label={t('kubernetes.addCluster')}
          >
            <AddIcon />
          </IconButton>
        )}
        {tab === 'clusters' && clusters.length > 0 && canProvision && (
          <IconButton
            size="small"
            color="primary"
            onClick={() => setDeployOpen(true)}
            title={t('kubernetes.provision.deployButton')}
            aria-label={t('kubernetes.provision.deployButton')}
          >
            <RocketIcon />
          </IconButton>
        )}
        {clusters.length > 0 && tab !== 'registries' && <FleetSearch onOpen={(o: FleetObject) => openObject(o)} />}
        {tab === 'registries' && canManage && !!registries?.length && (
          <IconButton
            size="small"
            color="primary"
            onClick={() => setRegistryAddOpen(true)}
            title={t('kubernetes.registries.add')}
            aria-label={t('kubernetes.registries.add')}
          >
            <AddIcon />
          </IconButton>
        )}
      </Box>
      {tab === 'overview' && clusters.length > 0 && (
        <Box sx={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
          <FleetOverviewPanel
            overview={overview}
            problemsLoaded={fleet.problems !== null || fleet.error}
            onTab={setTab}
            onOpenCluster={id => onClusterClick?.({ type: 'kubernetes-cluster', id })}
            onOpenProblem={(p: FleetProblem) => openObject(p)}
          />
        </Box>
      )}
      {tab === 'problems' && (
        <Box sx={{ flex: 1, minHeight: 0, overflow: 'auto' }}>
          <FleetProblems problems={fleet.problems} summary={fleet.summary} error={fleet.error} onOpen={(p: FleetProblem) => openObject(p)} />
        </Box>
      )}
      {tab === 'registries' && (
        <Box sx={{ flex: 1, minHeight: 0, position: 'relative' }}>
          {!!registries?.length && <PageBackdrop icon="ri-archive-stack-fill" />}
          <Box sx={{ position: 'relative' }}>
            <RegistriesPanel
              registries={registries}
              clusters={clusterChoices}
              canManage={canManage}
              addOpen={registryAddOpen}
              onAdd={() => setRegistryAddOpen(true)}
              onAddClose={() => setRegistryAddOpen(false)}
              onChanged={() => { void loadRegistries() }}
            />
          </Box>
        </Box>
      )}
      {(tab === 'clusters' || (tab === 'overview' && clusters.length === 0)) && (clusters.length === 0 ? (
        <Box
          sx={{
            flex: 1,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            textAlign: 'center',
            gap: 2,
          }}
        >
          <img
            src="/images/kubernetes-logo.svg"
            alt="Kubernetes"
            width={96}
            height={96}
            style={{ opacity: 0.85 }}
          />
          <Typography sx={{ color: 'text.secondary' }}>{t('kubernetes.empty')}</Typography>
          <Stack direction="row" spacing={1.5}>
            {canManage && (
              <Button variant="contained" startIcon={<AddIcon />} onClick={() => setImportOpen(true)}>
                {t('kubernetes.addCluster')}
              </Button>
            )}
            {canProvision && (
              <Button variant="outlined" startIcon={<RocketIcon />} onClick={() => setDeployOpen(true)}>
                {t('kubernetes.provision.deployButton')}
              </Button>
            )}
          </Stack>
        </Box>
      ) : (
        <Box sx={{ flex: 1, minHeight: 0, position: 'relative' }}>
          <PageBackdrop src="/images/kubernetes-logo.svg" />
          <Stack spacing={1.5} sx={{ position: 'relative' }}>
            {clusters.map(c => {
              const e = enrichment[c.id]
              return (
                <ClusterCard
                  key={c.id}
                  cluster={c}
                  util={e?.util ? { cpuPct: e.util.cpuPct, memPct: e.util.memPct } : null}
                  pods={e?.pods ?? null}
                  connectionName={c.proxmoxConnectionId ? (connectionNames[c.proxmoxConnectionId] ?? null) : null}
                  problems={fleet.summary ? (problemsOf.get(c.id) ?? { critical: 0, warning: 0 }) : null}
                  onClick={() => onClusterClick?.({ type: 'kubernetes-cluster', id: c.id })}
                  onDelete={canManageCluster(c.id) ? () => setDeleteTarget(c) : undefined}
                  onRecheck={recheck}
                  rechecking={rechecking.has(c.id)}
                  onDownloadKubeconfig={canManageCluster(c.id) ? handleDownloadKubeconfig : undefined}
                />
              )
            })}
          </Stack>
        </Box>
      ))}

      {canManage && (
        <ImportClusterDialog
          open={importOpen}
          onClose={() => setImportOpen(false)}
          onImported={() => {
            setImportOpen(false)
            void load()
            reloadQuota()
            notifyChanged(onClustersChanged)
          }}
        />
      )}
      {canProvision && (
        <KubernetesDeployWizard
          open={deployOpen}
          onClose={() => setDeployOpen(false)}
          onCreated={() => {
            // The dialog stays open on its "cluster ready" panel; the user
            // closes it from there.
            void load()
            reloadQuota()
            notifyChanged(onClustersChanged)
          }}
          // Its health is stored by then: show it without waiting for a reload.
          onIntegrated={() => {
            void load()
            reloadQuota()
            notifyChanged(onClustersChanged)
          }}
        />
      )}
      {canManage && (
        deleteTarget && (
          <DeleteClusterDialog
            key={deleteTarget.id}
            cluster={deleteTarget}
            canProvision={canProvision}
            onClose={() => setDeleteTarget(null)}
            onDeleted={() => { void load(); reloadQuota(); notifyChanged(onClustersChanged) }}
          />
        )
      )}

      <Snackbar
        open={!!downloadError}
        autoHideDuration={5000}
        onClose={() => setDownloadError(null)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'center' }}
      >
        <Alert severity="error" onClose={() => setDownloadError(null)} variant="filled">
          {downloadError}
        </Alert>
      </Snackbar>
    </Box>
  )
}
