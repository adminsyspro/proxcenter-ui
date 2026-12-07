'use client'
import { useEffect, useMemo, useState } from 'react'
import { Alert, Box, Chip, Dialog, DialogContent, DialogTitle, IconButton, List, ListItemButton, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import type { CatalogPackage } from '@/lib/k8s/helm/catalog'
import type { ChartSource } from '@/lib/k8s/helm/sourceRepo'
import { HELM_ICON, readErrorKey, releasePath } from './helmUi'
import { catalogErrorKey, catalogSearchPath, gitopsTools } from './catalogUi'
import { ChartSheet } from './ChartSheet'
import { PublisherBadges } from './PublisherBadges'
import { ABOVE_TASKBAR_DIALOG, SHEET_HOST_SX } from '../sidePanel'

type Loaded<T> = { state: 'loading' } | { state: 'ready'; value: T } | { state: 'error'; code: string }
type Origin = { source: ChartSource | null; values: string }

export interface UpgradeDialogProps {
  clusterId: string
  release: { namespace: string; name: string; chartName: string; chartVersion: string }
  open: boolean
  onClose: () => void
  onChanged: () => void
  /** Name of the Flux HelmRelease that carries the release. */
  fluxOwner?: string
  onOpenInfra?: () => void
}

/**
 * The candidates whose name is exactly the chart's: an upgrade keeps the chart
 * of the release (the server refuses another one with chart_mismatch), so a
 * chart of another name is never offered.
 */
export function sameNameCandidates(packages: CatalogPackage[], chartName: string): CatalogPackage[] {
  return packages.filter(p => p.name === chartName)
}

/** Opens the chart sheet in upgrade mode: from the remembered source, or from the chart the user picks. */
export function UpgradeDialog({ clusterId, release, open, onClose, onChanged, fluxOwner, onOpenInfra }: UpgradeDialogProps) {
  const t = useTranslations('kubernetes.helm')
  const { namespace, name, chartName, chartVersion } = release
  const [origin, setOrigin] = useState<Loaded<Origin>>({ state: 'loading' })
  const [candidates, setCandidates] = useState<Loaded<CatalogPackage[]> | null>(null)
  const [picked, setPicked] = useState<ChartSource | null>(null)
  const [tools, setTools] = useState<('argocd' | 'flux')[]>([])
  // The title of the deployment status while it replaces the sheet: the dialog then narrows.
  const [deployTitle, setDeployTitle] = useState<string | null>(null)

  useEffect(() => {
    if (!open) return
    const ac = new AbortController()
    setOrigin({ state: 'loading' })
    setCandidates(null)
    setPicked(null)
    fetch(`${releasePath(clusterId, { namespace, name })}/source`, { signal: ac.signal })
      .then(async res => {
        const body = await res.json().catch(() => null)
        if (ac.signal.aborted) return
        if (!res.ok || !body) { setOrigin({ state: 'error', code: String(body?.error ?? '') }); return }
        setOrigin({ state: 'ready', value: { source: body.source ?? null, values: typeof body.values === 'string' ? body.values : '' } })
      })
      .catch(err => { if ((err as Error).name !== 'AbortError') setOrigin({ state: 'error', code: '' }) })
    fetch(`/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/gitops`, { signal: ac.signal })
      .then(async res => (res.ok ? res.json().catch(() => null) : null))
      .then(body => { if (!ac.signal.aborted) setTools(gitopsTools(body && Array.isArray(body.rows) ? body : null)) })
      .catch(() => { if (!ac.signal.aborted) setTools([]) })
    return () => ac.abort()
  }, [clusterId, namespace, name, open])

  const unknown = origin.state === 'ready' && origin.value.source === null
  useEffect(() => {
    if (!open || !unknown) return
    if (!chartName) { setCandidates({ state: 'ready', value: [] }); return }
    const ac = new AbortController()
    setCandidates({ state: 'loading' })
    fetch(catalogSearchPath(clusterId, chartName, 0, false, false), { signal: ac.signal })
      .then(async res => {
        const body = await res.json().catch(() => null)
        if (ac.signal.aborted) return
        if (!res.ok) { setCandidates({ state: 'error', code: String(body?.error ?? '') }); return }
        setCandidates({ state: 'ready', value: Array.isArray(body?.packages) ? body.packages : [] })
      })
      .catch(err => { if ((err as Error).name !== 'AbortError') setCandidates({ state: 'error', code: '' }) })
    return () => ac.abort()
  }, [clusterId, chartName, open, unknown])

  const exact = useMemo(() => sameNameCandidates(candidates?.state === 'ready' ? candidates.value : [], chartName), [candidates, chartName])
  const source: ChartSource | null = origin.state === 'ready' ? (origin.value.source ?? picked) : null

  const body = () => {
    if (origin.state === 'loading') return <Box sx={{ display: 'flex', justifyContent: 'center', py: 3 }}><K8sSpinner size={24} /></Box>
    if (origin.state === 'error') return <Alert severity="error">{t(`error.${readErrorKey(origin.code)}`)}</Alert>
    if (source) {
      return (
        <ChartSheet
          clusterId={clusterId}
          source={source}
          canManage
          upgrade={{ namespace, release: name, currentVersion: chartVersion, overridesYaml: origin.value.values }}
          gitops={tools}
          fluxOwner={fluxOwner}
          onOpenInfra={onOpenInfra}
          onBack={origin.value.source ? onClose : () => setPicked(null)}
          onDone={() => { onChanged(); onClose() }}
          onClose={onClose}
          onDeploying={setDeployTitle}
        />
      )
    }
    return (
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
        <Typography color="text.secondary">{t('upgrade.unknown')}</Typography>
        {(!candidates || candidates.state === 'loading') && <Box sx={{ display: 'flex', justifyContent: 'center', py: 2 }}><K8sSpinner size={24} /></Box>}
        {candidates?.state === 'error' && <Alert severity="error">{t(`catalog.error.${catalogErrorKey(candidates.code)}`)}</Alert>}
        {candidates?.state === 'ready' && exact.length === 0 && (
          <Typography color="text.secondary">{t('upgrade.none')}</Typography>
        )}
        <Typography id="upgrade-exact" variant="caption" color="text.secondary" sx={{ display: exact.length ? 'block' : 'none' }}>{t('upgrade.exact')}</Typography>
        <CandidateList label="upgrade-exact" packages={exact} onPick={p => setPicked({ type: 'artifacthub', repo: p.repo.name, chart: p.name })} />
      </Box>
    )
  }

  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth={deployTitle ? 'sm' : 'md'} sx={ABOVE_TASKBAR_DIALOG}>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <i className={HELM_ICON} style={{ fontSize: 20 }} />
        <Box sx={{ flex: 1 }}>{deployTitle ?? t('upgrade.title', { name })}</Box>
        <IconButton size="small" onClick={onClose} aria-label={t('close')}><i className="ri-close-line" /></IconButton>
      </DialogTitle>
      <DialogContent dividers sx={{ minHeight: deployTitle ? 0 : 240, ...(source ? SHEET_HOST_SX : {}) }}>{body()}</DialogContent>
    </Dialog>
  )
}

function CandidateList({ label, packages, onPick }: { label: string; packages: CatalogPackage[]; onPick: (p: CatalogPackage) => void }) {
  const t = useTranslations('kubernetes.helm')
  if (packages.length === 0) return null
  return (
    <List dense disablePadding aria-labelledby={label}>
      {packages.map(p => (
        <ListItemButton key={p.id} data-testid="candidate" onClick={() => onPick(p)} sx={{ gap: 1.5, borderRadius: 1 }}>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap' }}>
              <Typography sx={{ fontWeight: 600 }}>{p.name}</Typography>
              <Typography variant="caption" color="text.secondary">{p.repo?.displayName || p.repo?.organization || p.repo?.name}</Typography>
              {p.official && <Chip size="small" variant="outlined" label={t('catalog.official')} />}
              <PublisherBadges verified={p.repo?.verifiedPublisher} signed={p.signed} />
            </Box>
            {p.description && <Typography variant="body2" color="text.secondary" noWrap>{p.description}</Typography>}
          </Box>
          <Typography variant="body2">{p.version}</Typography>
        </ListItemButton>
      ))}
    </List>
  )
}
