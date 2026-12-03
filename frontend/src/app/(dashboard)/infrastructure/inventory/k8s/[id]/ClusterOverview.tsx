'use client'
import { useEffect, useMemo, useState } from 'react'
import { Box } from '@mui/material'
import type { ResourceListItem, EventItem, NodeMetricsResult, K8sResourceKind } from '@/lib/k8s/types'
import { computeKpis, type OverviewKpis as Kpis } from '@/lib/k8s/overview/kpis'
import { IssuesPanel } from './IssuesPanel'
import { OverviewKpis } from './overview/OverviewKpis'
import { ClusterStatus } from './overview/ClusterStatus'
import { NodeHistory } from './overview/NodeHistory'
import { TopPodsCard } from './metrics/TopPodsCard'
import { InfraCard } from './infra/InfraCard'
import { RestartsList } from './overview/RestartsList'
import { WarningsList } from './overview/WarningsList'
import { detectIssues, type Issue } from '@/lib/k8s/issues'

interface ListFetch { items: ResourceListItem[]; truncated: boolean; errorCode?: string }

async function fetchList(clusterId: string, kind: string, signal: AbortSignal): Promise<ListFetch | null> {
  try {
    const res = await fetch(`/api/v1/k8s/clusters/${clusterId}/resources?kind=${kind}`, { signal })
    if (!res.ok) return null
    const body = await res.json()
    return { items: (body.items || []) as ResourceListItem[], truncated: !!body.truncated, errorCode: body.errorCode }
  } catch {
    return null
  }
}

/** The items of a list, or null when it could not be read (failed, or refused by the cluster). */
function readable(l: ListFetch | null): ResourceListItem[] | null {
  return l && !l.errorCode ? l.items : null
}

async function fetchEvents(clusterId: string, signal: AbortSignal): Promise<{ items: EventItem[]; errorCode?: string } | null> {
  try {
    const res = await fetch(`/api/v1/k8s/clusters/${clusterId}/events`, { signal })
    if (!res.ok) return null
    const body = await res.json()
    return { items: (body.items || []) as EventItem[], errorCode: body.errorCode }
  } catch {
    return null
  }
}

async function fetchMetrics(clusterId: string, signal: AbortSignal): Promise<{ value: NodeMetricsResult | null; errorCode?: string }> {
  try {
    const res = await fetch(`/api/v1/k8s/clusters/${clusterId}/metrics`, { signal })
    if (!res.ok) return { value: null, errorCode: 'unreachable' }
    const value = (await res.json()) as NodeMetricsResult
    return { value, errorCode: value.errorCode }
  } catch {
    return { value: null, errorCode: 'unreachable' }
  }
}

export function ClusterOverview({ clusterId, refreshTick = 0, onOpenResource, onOpenNamespacePods, canManage = false }: {
  clusterId: string
  refreshTick?: number
  /** k8s.manage: the Infrastructure card offers its actions. */
  canManage?: boolean
  /** Open a resource from the problems list, a cell or a list row (switches the explorer to its kind). */
  onOpenResource?: (kind: K8sResourceKind, item: ResourceListItem) => void
  /** Pods grouped by namespace in the honeycomb: show the pods of one. */
  onOpenNamespacePods?: (namespace: string) => void
}) {
  // Null until read; inside, null for a list that could not be read.
  const [lists, setLists] = useState<Record<'node' | 'pod' | 'deployment' | 'statefulset' | 'daemonset', ResourceListItem[] | null> | null>(null)
  const [podsTruncated, setPodsTruncated] = useState(false)
  const [events, setEvents] = useState<EventItem[]>([])
  const [eventsError, setEventsError] = useState<string | undefined>(undefined)
  const [metrics, setMetrics] = useState<{ value: NodeMetricsResult | null; errorCode?: string }>({ value: null })
  const [issues, setIssues] = useState<Issue[]>([])
  const [issuesLoading, setIssuesLoading] = useState(true)
  // A list the problem check reads could not be read: "no problem" would be a guess.
  const [issuesUnread, setIssuesUnread] = useState(false)

  useEffect(() => {
    const ac = new AbortController()
    void (async () => {
      // The lists are read once per open or refresh (never polled): the problems,
      // the KPI cards and the honeycomb share them.
      const [n, dep, pod, ev, m, sts, ds, job, pvc] = await Promise.all([
        fetchList(clusterId, 'node', ac.signal),
        fetchList(clusterId, 'deployment', ac.signal),
        fetchList(clusterId, 'pod', ac.signal),
        fetchEvents(clusterId, ac.signal),
        fetchMetrics(clusterId, ac.signal),
        fetchList(clusterId, 'statefulset', ac.signal),
        fetchList(clusterId, 'daemonset', ac.signal),
        fetchList(clusterId, 'job', ac.signal),
        fetchList(clusterId, 'pvc', ac.signal),
      ])
      if (ac.signal.aborted) return
      setIssues(detectIssues({
        nodes: n?.items, pods: pod?.items, deployments: dep?.items, statefulsets: sts?.items,
        daemonsets: ds?.items, jobs: job?.items, pvcs: pvc?.items,
      }))
      setIssuesLoading(false)
      setIssuesUnread([n, dep, pod, sts, ds, job, pvc].some(l => !l || !!l.errorCode))
      setLists({ node: readable(n), pod: readable(pod), deployment: readable(dep), statefulset: readable(sts), daemonset: readable(ds) })
      setPodsTruncated(pod?.truncated ?? false)
      setEvents(ev?.items ?? [])
      setEventsError(ev ? ev.errorCode : 'unreachable')
      setMetrics(m)
    })()
    return () => ac.abort()
  }, [clusterId, refreshTick])

  // CPU and memory cards follow metrics-server every 5 s (instantaneous
  // samples); the lists and the Proxmox history are not polled.
  useEffect(() => {
    let cancelled = false
    const ac = new AbortController()
    const id = setInterval(() => {
      // fetchMetrics resolves on every failure, so the catch never fires.
      fetchMetrics(clusterId, ac.signal).then(m => {
        if (!cancelled && !ac.signal.aborted) setMetrics(m)
      }).catch(() => {})
    }, 5000)
    return () => { cancelled = true; ac.abort(); clearInterval(id) }
  }, [clusterId])

  const kpis: Kpis | null = useMemo(() => (lists
    ? computeKpis({ nodes: lists.node, pods: lists.pod, deployments: lists.deployment, statefulsets: lists.statefulset, daemonsets: lists.daemonset, metrics: metrics.value })
    : null), [lists, metrics])
  const open = (kind: K8sResourceKind, item: ResourceListItem) => onOpenResource?.(kind, item)

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 2, width: '100%' }}>
      <OverviewKpis kpis={kpis} />
      <ClusterStatus
        clusterId={clusterId}
        loading={!lists}
        nodes={lists?.node ?? null}
        pods={lists?.pod ?? null}
        podsTruncated={podsTruncated}
        onOpen={open}
        onOpenNamespace={ns => onOpenNamespacePods?.(ns)}
      />
      <NodeHistory clusterId={clusterId} refreshTick={refreshTick} />
      <TopPodsCard clusterId={clusterId} refreshTick={refreshTick} onOpen={open} />
      <InfraCard clusterId={clusterId} canManage={canManage} />
      <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', lg: '1fr 1fr' }, gap: 2 }}>
        <IssuesPanel issues={issues} loading={issuesLoading} unread={issuesUnread} onOpen={onOpenResource} />
        <RestartsList pods={lists ? lists.pod : null} loading={!lists} onOpen={open} />
      </Box>
      <WarningsList events={events} error={eventsError} loading={!lists} />
    </Box>
  )
}
