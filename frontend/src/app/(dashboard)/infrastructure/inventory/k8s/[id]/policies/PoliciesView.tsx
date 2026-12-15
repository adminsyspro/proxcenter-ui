'use client'
import { useCallback, useEffect, useState } from 'react'
import { Alert, Box, Chip, Tab, Tabs, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import K8sLoading from '@/components/k8s/K8sLoading'
import type { ResourceListItem } from '@/lib/k8s/types'
import { RulesTab } from './RulesTab'
import { ViolationsTab } from './ViolationsTab'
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

/**
 * Kyverno's policies in a cluster: ProxCenter's rules (whoever sees the whole
 * cluster; changed by whoever manages it) and the violations the reports
 * hold (a project member, those of its namespaces only). Read when the view
 * opens and on the explorer's refresh, never polled.
 */
export function PoliciesView({ clusterId, namespace, clusterWide, namespaces, refreshTick = 0, onOpenResource }: {
  clusterId: string
  namespace: string
  clusterWide: boolean
  namespaces: string[]
  refreshTick?: number
  onOpenResource?: (kind: string, item: ResourceListItem) => void
}) {
  const t = useTranslations('kubernetes.policies')
  const [tab, setTab] = useState<'rules' | 'violations'>(clusterWide ? 'rules' : 'violations')
  const [tick, setTick] = useState(0)
  const [policyFilter, setPolicyFilter] = useState<string | null>(null)
  const base = `/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/policies`
  const info = useJson<PoliciesInfo>(clusterWide ? base : null, refreshTick + tick)
  const violations = useJson<ViolationsInfo>(`${base}/violations`, refreshTick + tick)
  const reload = useCallback(() => setTick(n => n + 1), [])

  const waiting = violations.state === 'loading' || (clusterWide && info.state === 'loading')
  if (waiting) return <K8sLoading />
  const count = violations.state === 'ready' ? violations.value.violations.length : null

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, minHeight: 0 }} data-testid="policies-view">
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
        <i className={POLICIES_ICON} style={{ fontSize: 20 }} />
        <Typography variant="h6" sx={{ fontSize: '1rem' }}>{t('title')}</Typography>
        {info.state === 'ready' && info.value.brick?.version && <Typography variant="caption" color="text.secondary">{t('engine', { version: info.value.brick.version })}</Typography>}
      </Box>
      {/* A project member has the violations only: no tab bar for a single tab. */}
      {clusterWide && (
        <Tabs value={tab} onChange={(_, v) => setTab(v)} sx={{ minHeight: 36, '& .MuiTab-root': { minHeight: 36, py: 0.5, textTransform: 'none' } }}>
          <Tab value="rules" label={t('tab.rules')} />
          <Tab value="violations" label={<Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>{t('tab.violations')}{count !== null && count > 0 && <Chip size="small" variant="outlined" label={count} />}</Box>} />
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
    </Box>
  )
}
