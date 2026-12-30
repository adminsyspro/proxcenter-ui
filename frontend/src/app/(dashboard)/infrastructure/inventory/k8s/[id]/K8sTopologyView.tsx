'use client'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Box, Alert, Typography, ToggleButton, ToggleButtonGroup } from '@mui/material'
import { useTranslations } from 'next-intl'
import type { K8sTopologyData, DetailRef } from '@/lib/k8s/topologyTypes'
import type { ResourceListItem } from '@/lib/k8s/types'
import type { KindDef } from '@/lib/k8s/resourceKinds'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import { applyView, defaultCollapsed, regroup, searchMatches, troublePath, type GroupMode } from '@/lib/k8s/topology/view'
import type { BuildGraphOptions } from '@/lib/k8s/buildK8sTopologyGraph'
import { K8sTopologyCanvas } from './K8sTopologyCanvas'
import { ClusterFilters } from './topologyNodes/ClusterFilters'
import { ResourceDrawer } from './ResourceDrawer'
import { NodesView } from './NodesView'
import K8sSpinner from '@/components/k8s/K8sSpinner'

type FetchStatus = 'idle' | 'loading' | 'ok' | 'forbidden' | 'unreachable'
type Tab = 'cluster' | 'nodes'

/** A search waits for the typing to pause before it reframes the view. */
const SEARCH_DELAY_MS = 250

const FRAME_ICON: Record<GroupMode, string> = { namespace: 'ri-folder-3-line', app: 'ri-apps-line', none: 'ri-git-branch-line' }

interface K8sTopologyViewProps {
  clusterId: string
  namespace: string
  refreshTick: number
}

/**
 * The cluster as a graph: one frame per namespace (or application, or none),
 * the healthy frames folded to a summary, kinds and the network path to pick
 * on the left, a search that opens and frames what it finds. The Nodes tab
 * shows the Proxmox hosts and the Kubernetes nodes they run.
 */
export function K8sTopologyView({ clusterId, namespace, refreshTick }: K8sTopologyViewProps) {
  const t = useTranslations('kubernetes.topology')

  const [data, setData] = useState<K8sTopologyData | null>(null)
  const [status, setStatus] = useState<FetchStatus>('idle')
  const [drawerItem, setDrawerItem] = useState<ResourceListItem | null>(null)
  const [drawerKind, setDrawerKind] = useState<KindDef | null>(null)
  const [tab, setTab] = useState<Tab>('cluster')
  const [grouping, setGrouping] = useState<GroupMode>('namespace')
  const [flow, setFlow] = useState(false)
  // Kinds the user unticked, and frames as the user left them: both survive a refresh.
  const [unticked, setUnticked] = useState<Set<string>>(() => new Set())
  const [folding, setFolding] = useState<{ scope: string; folded: Set<string>; known: Set<string> } | null>(null)
  const shownFor = useRef<string | null>(null)
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')

  useEffect(() => {
    const ac = new AbortController()
    const ns = namespace || 'all'
    // Another cluster or namespace starts afresh; a refresh keeps the graph on screen while it reads.
    if (shownFor.current !== `${clusterId}/${ns}`) {
      shownFor.current = `${clusterId}/${ns}`
      setData(null)
      setStatus('loading')
      setDrawerItem(null)
      setUnticked(new Set())
    }
    fetch(`/api/v1/k8s/clusters/${clusterId}/topology?namespace=${ns}`, { signal: ac.signal })
      .then(async (res) => {
        if (ac.signal.aborted) return
        if (res.status === 403) { setStatus('forbidden'); return }
        if (!res.ok) { setStatus('unreachable'); return }
        const body = (await res.json()) as K8sTopologyData
        setData(body)
        setStatus('ok')
      })
      .catch(() => {
        if (ac.signal.aborted) return
        setStatus('unreachable')
      })
    return () => ac.abort()
  }, [clusterId, namespace, refreshTick])

  useEffect(() => {
    const id = setTimeout(() => setQuery(search), SEARCH_DELAY_MS)
    return () => clearTimeout(id)
  }, [search])

  const grouped = useMemo(() => (data ? regroup(data, grouping) : null), [data, grouping])
  const scope = `${clusterId}/${namespace}/${grouping}`
  // The healthy frames start folded; frames the user opened or closed stay so, new ones take the default.
  const collapsed = useMemo(() => {
    if (!grouped) return new Set<string>()
    const byDefault = defaultCollapsed(grouped)
    if (folding?.scope !== scope) return byDefault
    return new Set(grouped.groups.map(g => g.key).filter(k => (folding.known.has(k) ? folding.folded.has(k) : byDefault.has(k))))
  }, [grouped, folding, scope])
  const kinds = useMemo(() => new Set((data?.resources ?? []).map(r => r.kind).filter(k => !unticked.has(k))), [data, unticked])

  const found = useMemo(() => (grouped && query.trim() ? searchMatches(grouped, query) : null), [grouped, query])
  const view = useMemo(() => {
    if (!grouped) return null
    // The frames of what is searched open.
    const folded = found ? new Set([...collapsed].filter(k => !found.groups.has(k))) : collapsed
    return { ...applyView(grouped, { kinds, flow, collapsed: folded }), folded }
  }, [grouped, kinds, flow, collapsed, found])

  const trouble = useMemo(() => (view ? troublePath(view.data) : undefined), [view])

  const kindCounts = useMemo(() => {
    const counts = new Map<string, number>()
    for (const r of data?.resources ?? []) counts.set(r.kind, (counts.get(r.kind) ?? 0) + 1)
    return [...counts.entries()]
  }, [data])

  const setFolded = useCallback((folded: Set<string>) => {
    setFolding({ scope, folded, known: new Set(grouped?.groups.map(g => g.key) ?? []) })
  }, [scope, grouped])
  const toggleGroup = useCallback((key: string) => {
    const next = new Set(collapsed)
    if (next.has(key)) next.delete(key)
    else next.add(key)
    setFolded(next)
  }, [collapsed, setFolded])
  const toggleKind = (kind: string) => setUnticked(prev => {
    const next = new Set(prev)
    if (next.has(kind)) next.delete(kind)
    else next.add(kind)
    return next
  })
  const unreadable = Object.entries(data?.meta.perKind ?? {}).filter(([, v]) => v.unreadable).map(([k]) => k)

  const buildOptions: BuildGraphOptions | undefined = useMemo(() => (view
    ? { withInfra: false, collapsed: view.folded, summaries: view.summaries, frameIcon: FRAME_ICON[grouping], onToggleGroup: toggleGroup }
    : undefined), [view, grouping, toggleGroup])

  function handleDetailRef(ref: DetailRef, kindStr: string) {
    const kd = kindByApiKind(kindStr)
    if (!kd) return
    setDrawerKind(kd)
    setDrawerItem({ kind: ref.kind, name: ref.name, namespace: ref.namespace, uid: ref.uid ?? '', createdAt: '', summary: {} })
  }

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      {status === 'loading' && (
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', flex: 1, gap: 1.5 }}>
          <K8sSpinner size={24} />
          <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('status.loading')}</Typography>
        </Box>
      )}

      {status === 'forbidden' && <Box sx={{ p: 2 }}><Alert severity="error">{t('status.forbidden')}</Alert></Box>}
      {status === 'unreachable' && <Box sx={{ p: 2 }}><Alert severity="error">{t('status.unreachable')}</Alert></Box>}

      {status === 'ok' && data && view && (
        <>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 1.5, py: 0.75, borderBottom: '1px solid', borderColor: 'divider', flexShrink: 0 }}>
            <ToggleButtonGroup size="small" exclusive value={tab} onChange={(_, v) => { if (v) setTab(v) }}>
              <ToggleButton value="cluster" sx={{ textTransform: 'none', px: 1.5 }}>{t('tabCluster')}</ToggleButton>
              <ToggleButton value="nodes" sx={{ textTransform: 'none', px: 1.5 }}>{t('nodes.tab')}</ToggleButton>
            </ToggleButtonGroup>
          </Box>

          <Box sx={{ flexShrink: 0 }}>
            {data.meta.truncated && <Alert severity="warning" sx={{ mx: 2, mt: 1, py: 0.5 }}>{t('meta.truncated')}</Alert>}
            {Object.values(data.meta.perKind).some((v) => v.capped) && <Alert severity="info" sx={{ mx: 2, mt: 1, py: 0.5 }}>{t('meta.capped')}</Alert>}
            {data.meta.correlation.ambiguous > 0 && <Alert severity="warning" sx={{ mx: 2, mt: 1, py: 0.5 }}>{t('meta.ambiguous')}</Alert>}
            {unreadable.length > 0 && <Alert severity="info" sx={{ mx: 2, mt: 1, py: 0.5 }}>{t('meta.unreadable', { kinds: unreadable.join(', ') })}</Alert>}
            {tab === 'nodes' && data.infra.bridgeStatus !== 'enabled' && <Alert severity="info" sx={{ mx: 2, mt: 1, py: 0.5 }}>{t('bridge.disabled')}</Alert>}
          </Box>

          <Box sx={{ flex: 1, minHeight: 0, display: 'flex' }}>
            {tab === 'nodes' && <Box sx={{ flex: 1, minWidth: 0 }}><NodesView data={data} onDetailRef={handleDetailRef} /></Box>}

            {tab === 'cluster' && (
              <>
                <ClusterFilters
                  flow={flow}
                  onFlow={setFlow}
                  grouping={grouping}
                  onGrouping={setGrouping}
                  search={search}
                  onSearch={setSearch}
                  kindCounts={kindCounts}
                  kinds={kinds}
                  onToggleKind={toggleKind}
                  onFoldAll={() => setFolded(new Set(grouped?.groups.map(g => g.key) ?? []))}
                  onUnfoldAll={() => setFolded(new Set())}
                  noMatch={!!found && found.ids.size === 0}
                />
                <Box sx={{ flex: 1, minWidth: 0 }}>
                  {view.data.groups.length > 0 ? (
                    <K8sTopologyCanvas
                      data={view.data}
                      onDetailRef={handleDetailRef}
                      buildOptions={buildOptions}
                      highlight={found?.ids ?? null}
                      troubleEdges={trouble}
                      fitKey={`${grouping}/${flow}/${refreshTick}/${data.resources.length}`}
                    />
                  ) : (
                    <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: '100%' }}>
                      <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('toolbar.noResults')}</Typography>
                    </Box>
                  )}
                </Box>
              </>
            )}
          </Box>

          {drawerItem && drawerKind && (
            <ResourceDrawer
              clusterId={clusterId}
              kind={drawerKind}
              item={drawerItem}
              onClose={() => setDrawerItem(null)}
            />
          )}
        </>
      )}
    </Box>
  )
}
