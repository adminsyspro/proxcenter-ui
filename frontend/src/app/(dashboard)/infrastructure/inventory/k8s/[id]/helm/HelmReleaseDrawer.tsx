'use client'
import { useCallback, useMemo, useState } from 'react'
import { Alert, Box, Button, Chip, Drawer, IconButton, Tab, Tabs, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import { chartLabel, currentRevision, defaultComparison, HELM_ICON, readErrorKey, statusColor, type ReleaseRow } from './helmUi'
import { useHistory, useRevisions } from './useRevision'
import { ComparePane, HistoryPane, TextPane } from './HelmRevisionPanes'
import { HelmActionDialog, type HelmAction } from './HelmActionDialog'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { ReleaseProxmoxBlock } from './ReleaseProxmoxBlock'
import { UpgradeDialog } from './UpgradeDialog'
import { BRICK_NAMESPACE } from '@/lib/k8s/infra/bricks'
import { SIDE_PANEL_ACTIONS, sidePanelSlots } from '../sidePanel'

/** The namespaces of the infrastructure bricks: their releases are the bricks' own. */
const isBrickRelease = (namespace: string) => Object.values(BRICK_NAMESPACE).includes(namespace)

const TABS = ['history', 'values', 'manifest', 'notes', 'compare'] as const
type TabName = (typeof TABS)[number]

/** One release: its revisions, values, manifest and notes, and the rollback and uninstall actions. */
export function HelmReleaseDrawer({
  clusterId, release, canManage, onClose, onChanged, onOpenInfra,
}: {
  clusterId: string
  release: ReleaseRow | null
  canManage: boolean
  onClose: () => void
  onChanged: () => void
  /** Shows the infrastructure bricks card. */
  onOpenInfra?: () => void
}) {
  return (
    <Drawer
      anchor="right"
      open={!!release}
      onClose={onClose}
      slotProps={sidePanelSlots(760)}
    >
      {release && (
        <ReleaseDetail key={`${release.namespace}/${release.name}`} clusterId={clusterId} release={release} canManage={canManage} onClose={onClose} onChanged={onChanged} onOpenInfra={onOpenInfra} />
      )}
    </Drawer>
  )
}

function ReleaseDetail({ clusterId, release, canManage, onClose, onChanged, onOpenInfra }: {
  clusterId: string
  release: ReleaseRow
  canManage: boolean
  onClose: () => void
  onChanged: () => void
  onOpenInfra?: () => void
}) {
  const t = useTranslations('kubernetes.helm')
  const [tab, setTab] = useState<TabName>('history')
  const [tick, setTick] = useState(0)
  const [upgradeOpen, setUpgradeOpen] = useState(false)
  const [action, setAction] = useState<HelmAction | null>(null)
  const [shown, setShown] = useState<number | null>(null)
  const [pair, setPair] = useState<[number, number] | null>(null)
  const history = useHistory(clusterId, release, tick)
  const revisions = useMemo(() => (history.state === 'ready' ? history.value : []), [history])
  const current = currentRevision(revisions)
  const shownRevision = shown ?? current ?? release.revision
  const compared = pair ?? defaultComparison(revisions)

  const wanted = useMemo(() => {
    if (tab === 'compare') return compared ?? []
    return tab === 'history' ? [] : [shownRevision]
  }, [tab, compared, shownRevision])
  const details = useRevisions(clusterId, release, wanted)

  // A release uninstalled without its history is gone: the drawer closes with the dialog.
  const [gone, setGone] = useState(false)
  const kind = action?.kind
  const done = useCallback((succeeded: boolean) => {
    if (succeeded && kind === 'uninstall') setGone(true)
    setTick(n => n + 1)
    onChanged()
  }, [onChanged, kind])

  const refresh = useCallback(() => { setTick(n => n + 1); onChanged() }, [onChanged])

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0, gap: 1 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <i className={HELM_ICON} style={{ fontSize: 22 }} />
        <Typography variant="h6" sx={{ fontSize: '1.05rem', fontWeight: 600 }} noWrap>{release.name}</Typography>
        <Chip size="small" icon={<i className="ri-stack-line" />} label={release.namespace} />
        <Chip size="small" variant="outlined" color={statusColor(release.status)} label={t(`status.${release.status}`)} />
        <Box sx={{ flex: 1 }} />
        <IconButton size="small" onClick={onClose} aria-label={t('close')}><i className="ri-close-line" /></IconButton>
      </Box>
      <Typography variant="body2" color="text.secondary">
        {[chartLabel(release), release.appVersion ? t('appVersion', { version: release.appVersion }) : ''].filter(Boolean).join(' · ')}
      </Typography>
      {isBrickRelease(release.namespace) && (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
          <Typography variant="body2" color="text.secondary">{t('release.brick')}</Typography>
          {onOpenInfra && <Button size="small" variant="text" onClick={onOpenInfra}>{t('release.openInfra')}</Button>}
        </Box>
      )}
      {canManage && (
        <Box data-actions sx={SIDE_PANEL_ACTIONS}>
          {!isBrickRelease(release.namespace) && (
            <Button size="small" variant="outlined" startIcon={<i className="ri-refresh-line" />} onClick={() => setUpgradeOpen(true)}>
              {t('release.update')}
            </Button>
          )}
          <Button size="small" color="error" variant="outlined" startIcon={<i className="ri-delete-bin-line" />} onClick={() => setAction({ kind: 'uninstall' })}>
            {t('uninstall.button')}
          </Button>
        </Box>
      )}

      <ReleaseProxmoxBlock clusterId={clusterId} namespace={release.namespace} release={release.name} refreshKey={tick} />

      <Tabs value={tab} onChange={(_, v) => setTab(v)} sx={{ minHeight: 36, '& .MuiTab-root': { minHeight: 36 } }}>
        {TABS.map(name => <Tab key={name} value={name} label={t(`tab.${name}`)} disabled={name === 'compare' && revisions.length < 2} />)}
      </Tabs>

      <Box sx={{ flex: 1, minHeight: 0, overflow: 'auto', display: 'flex', flexDirection: 'column' }}>
        {history.state === 'loading' && <Box sx={{ display: 'flex', justifyContent: 'center', py: 3 }}><K8sSpinner size={22} /></Box>}
        {history.state === 'error' && <Alert severity="error">{t(`error.${readErrorKey(history.code)}`)}</Alert>}
        {history.state === 'ready' && tab === 'history' && (
          <HistoryPane revisions={revisions} current={current} canManage={canManage} onRollback={r => setAction({ kind: 'rollback', revision: r.revision, from: current })} />
        )}
        {history.state === 'ready' && (tab === 'values' || tab === 'manifest' || tab === 'notes') && (
          <TextPane revisions={revisions} revision={shownRevision} onRevision={setShown} loaded={details[shownRevision]} aspect={tab} />
        )}
        {history.state === 'ready' && tab === 'compare' && compared && (
          <ComparePane
            revisions={revisions}
            left={compared[0]}
            right={compared[1]}
            onLeft={rev => setPair([rev, compared[1]])}
            onRight={rev => setPair([compared[0], rev])}
            details={details}
          />
        )}
      </Box>

      {upgradeOpen && (
        <UpgradeDialog
          clusterId={clusterId}
          release={{ namespace: release.namespace, name: release.name, chartName: release.chart ?? '', chartVersion: release.chartVersion ?? '' }}
          open
          fluxOwner={history.fluxOwner}
          onOpenInfra={onOpenInfra}
          onClose={() => {
            // Closed during the moment a succeeded upgrade stays in sight: the release changed all the same.
            setUpgradeOpen(false)
            refresh()
          }}
          onChanged={refresh}
        />
      )}
      {action && (
        <HelmActionDialog
          clusterId={clusterId}
          release={release}
          action={action}
          onClose={() => { setAction(null); if (gone) onClose() }}
          onDone={done}
        />
      )}
    </Box>
  )
}
