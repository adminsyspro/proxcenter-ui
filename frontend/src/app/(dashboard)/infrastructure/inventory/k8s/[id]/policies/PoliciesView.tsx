'use client'
import { useCallback, useEffect, useState } from 'react'
import { Alert, Box, Chip, Tab, Tabs, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import K8sLoading from '@/components/k8s/K8sLoading'
import type { ResourceListItem } from '@/lib/k8s/types'
import { RulesTab } from './RulesTab'
import { ViolationsTab } from './ViolationsTab'
import { NetworkTab } from './NetworkTab'
import type { NetworkView } from '@/lib/k8s/network/view'
import { POLICIES_ICON, readErrorKey, type PoliciesInfo, type ViolationsInfo } from './policiesUi'

type Loaded<T> = { state: 'loading' } | { state: 'error'; code: string } | { state: 'ready'; value: T }

function useJson<T>(url: string | null, tick: number): Loaded<T> {
  const [loaded, setLoaded] = useState<Loaded<T>>({ state: 'loading' })
  useEffect(() => {
    if (!url) return
    const ac = new AbortController()
    fetch(url, { signal: ac.signal, cache: 'no-store' })
      .then(async res => {
        const body = await res.json().catch(() => null)
        setLoaded(res.ok ? { state: 'ready', value: body as T } : { state: 'error', code: readErrorKey(body?.error) })
      })
      .catch(err => { if ((err as Error).name !== 'AbortError') setLoaded({ state: 'error', code: 'unreachable' }) })
    return () => ac.abort()
  }, [url, tick])
  return loaded
}

type PolicyTab = 'rules' | 'violations' | 'network'

/** The tabs a caller has: Kyverno's rules (whoever sees the whole cluster) and violations when it runs, the network always. */
export function policyTabs(kyverno: boolean, clusterWide: boolean): PolicyTab[] {
  if (!kyverno) return ['network']
  return clusterWide ? ['rules', 'violations', 'network'] : ['violations', 'network']
}

/**
 * The policies of a cluster. With Kyverno: ProxCenter's rules (whoever sees
 * the whole cluster; changed by whoever manages it) and the violations the
 * reports hold (a project member, those of its namespaces only). With or
 * without it: the network, what the NetworkPolicies let in. Each tab is read
 * when it opens and on the explorer's refresh, never polled.
 */
export function PoliciesView({ clusterId, namespace, clusterWide, kyverno, namespaces, refreshTick = 0, onOpenResource }: {
  clusterId: string
  namespace: string
  clusterWide: boolean
  /** Kyverno runs in the cluster: its rules and violations are offered. */
  kyverno: boolean
  namespaces: string[]
  refreshTick?: number
  onOpenResource?: (kind: string, item: ResourceListItem) => void
}) {
  const t = useTranslations('kubernetes.policies')
  const tabs = policyTabs(kyverno, clusterWide)
  const [picked, setTab] = useState<PolicyTab>(tabs[0])
  const tab = tabs.includes(picked) ? picked : tabs[0]
  const [tick, setTick] = useState(0)
  const [policyFilter, setPolicyFilter] = useState<string | null>(null)
  const base = `/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/policies`
  const info = useJson<PoliciesInfo>(kyverno && clusterWide ? base : null, refreshTick + tick)
  const violations = useJson<ViolationsInfo>(kyverno ? `${base}/violations` : null, refreshTick + tick)
  const network = useJson<NetworkView>(tab === 'network' ? `${base}/network` : null, refreshTick + tick)
  const reload = useCallback(() => setTick(n => n + 1), [])

  const waiting = (kyverno && violations.state === 'loading') || (kyverno && clusterWide && info.state === 'loading') || (tab === 'network' && network.state === 'loading')
  if (waiting) return <K8sLoading />
  const count = violations.state === 'ready' ? violations.value.violations.length : null

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, minHeight: 0 }} data-testid="policies-view">
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
        <i className={POLICIES_ICON} style={{ fontSize: 20 }} />
        <Typography variant="h6" sx={{ fontSize: '1rem' }}>{t('title')}</Typography>
        {info.state === 'ready' && info.value.brick?.version && <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('engine', { version: info.value.brick.version })}</Typography>}
      </Box>
      {/* Without Kyverno, the network only: no tab bar for a single tab. */}
      {tabs.length > 1 && (
        <Tabs value={tab} onChange={(_, v) => setTab(v)} sx={{ minHeight: 36, '& .MuiTab-root': { minHeight: 36, py: 0.5, textTransform: 'none' } }}>
          {tabs.includes('rules') && <Tab value="rules" label={t('tab.rules')} />}
          <Tab value="violations" label={<Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>{t('tab.violations')}{count !== null && count > 0 && <Chip size="small" variant="outlined" label={count} />}</Box>} />
          <Tab value="network" label={t('tab.network')} />
        </Tabs>
      )}
      {tab === 'rules' && info.state === 'error' && <Alert severity="error">{t(`readError.${info.code}`)}</Alert>}
      {tab === 'rules' && info.state === 'ready' && (
        <RulesTab
          clusterId={clusterId} info={info.value} namespaces={namespaces} onChanged={reload}
          onShowViolations={policy => { setPolicyFilter(policy); setTab('violations') }}
        />
      )}
      {tab === 'violations' && violations.state === 'error' && <Alert severity="error">{t(`readError.${violations.code}`)}</Alert>}
      {tab === 'violations' && violations.state === 'ready' && (
        <ViolationsTab key={policyFilter ?? ''} info={violations.value} namespace={namespace} initialPolicy={policyFilter} onOpenResource={onOpenResource} />
      )}
      {tab === 'network' && network.state === 'error' && <Alert severity="error">{t(`readError.${network.code}`)}</Alert>}
      {tab === 'network' && network.state === 'ready' && (
        <NetworkTab clusterId={clusterId} namespace={namespace} info={network.value} onChanged={reload} onOpenResource={onOpenResource} />
      )}
    </Box>
  )
}
