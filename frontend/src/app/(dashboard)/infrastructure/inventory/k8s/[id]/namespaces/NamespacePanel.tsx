'use client'
import { useCallback, useEffect, useState } from 'react'
import { Alert, Box, Button, Tooltip, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import K8sLoading from '@/components/k8s/K8sLoading'
import { useTooltipSlotProps } from '@/lib/ui/tooltipSlotProps'
import type { NamespaceState } from '@/lib/k8s/namespaces/spec'
import { VIEW_OF, contentParts } from './contents'
import { DrawerSection } from '../drawer/DrawerSection'
import { SIDE_PANEL_ACTIONS } from '../sidePanel'
import { NamespaceDialog } from './NamespaceDialog'
import { NamespaceDeleteDialog } from './NamespaceDeleteDialog'

/**
 * The namespace part of a namespace's drawer: what it holds (each count opens
 * its view, filtered), its Pod Security level, what manages it, and with
 * k8s.manage, Edit and Delete.
 */
export function NamespacePanel({ clusterId, name, canManage, canDelete = canManage, refreshKey, onOpenView, onChanged, onDeleted }: {
  clusterId: string
  name: string
  /** Changing the namespace (labels, Pod Security, quota): an administrator of the cluster. */
  canManage: boolean
  /** Deleting it: the same, or the owner of the project holding it. */
  canDelete?: boolean
  /** Changes when the drawer is refreshed. */
  refreshKey: number
  onOpenView?: (view: string, namespace: string) => void
  onChanged: () => void
  onDeleted: () => void
}) {
  const t = useTranslations('kubernetes.namespaces')
  const tooltipSlotProps = useTooltipSlotProps()
  const [ns, setNs] = useState<NamespaceState | null>(null)
  const [failed, setFailed] = useState(false)
  const [dialog, setDialog] = useState<'edit' | 'delete' | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const load = useCallback(async () => {
    const res = await fetch(`/api/v1/k8s/clusters/${clusterId}/namespaces/${encodeURIComponent(name)}`, { cache: 'no-store' }).catch(() => null)
    const body = res?.ok ? ((await res.json().catch(() => null)) as NamespaceState | null) : null
    setNs(body)
    setFailed(!body)
  }, [clusterId, name])

  useEffect(() => { void load() }, [load, refreshKey])

  if (!ns) {
    if (!failed) return <K8sLoading minHeight={100} />
    return (
      <Alert
        severity='warning' sx={{ mt: 1 }} data-testid='namespace-panel-error'
        action={<Button size='small' color='inherit' onClick={() => { setFailed(false); void load() }}>{t('retry')}</Button>}
      >
        {t('readError')}
      </Alert>
    )
  }
  const parts = ns.contents ? contentParts(ns.contents) : []

  return (
    <Box data-testid='namespace-panel'>
      {(canManage || canDelete) && (
        <Box data-actions sx={{ ...SIDE_PANEL_ACTIONS, mt: 1 }}>
          {canManage && (
            <Button size='small' variant='outlined' color='inherit' startIcon={<i className='ri-edit-line' />} onClick={() => setDialog('edit')}>
              {t('edit')}
            </Button>
          )}
          {canDelete && <Tooltip title={ns.protected ? t('protected') : ''} slotProps={tooltipSlotProps}>
            {/* The span carries the action buttons' share of the row, the tooltip needs it on a disabled button. */}
            <Box component='span' sx={{ flex: '1 1 0', minWidth: 'max-content', display: 'flex' }}>
              <Button fullWidth size='small' variant='outlined' color='error' startIcon={<i className='ri-delete-bin-line' />} disabled={ns.protected} onClick={() => setDialog('delete')}>
                {t('delete.action')}
              </Button>
            </Box>
          </Tooltip>}
        </Box>
      )}
      {notice && <Alert severity='warning' sx={{ mt: 1 }} onClose={() => setNotice(null)}>{notice}</Alert>}

      <DrawerSection title={t('content.title')} icon='ri-inbox-line'>
        {!ns.contents && <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('content.unknown')}</Typography>}
        {ns.contents && parts.length === 0 && <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('content.empty')}</Typography>}
        {parts.length > 0 && (
          <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 0.75 }}>
            {parts.map(p => (
              <Button
                key={p.key} size='small' variant='outlined' color='inherit' data-testid={`ns-content-${p.key}`}
                onClick={onOpenView ? () => onOpenView(VIEW_OF[p.key], ns.name) : undefined} disabled={!onOpenView}
                sx={{ textTransform: 'none', py: 0.25 }}
              >
                {p.key === 'pods' && ns.contents
                  ? t('content.podsRunning', { count: p.count, running: ns.contents.podsRunning })
                  : t(`content.${p.key}`, { count: p.count })}
              </Button>
            ))}
          </Box>
        )}
        {ns.contents?.truncated && <Typography variant='caption' component='div' sx={{ color: 'text.secondary', mt: 0.5 }}>{t('content.truncated')}</Typography>}
      </DrawerSection>

      <DrawerSection title={t('security.title')} icon='ri-shield-check-line'>
        <Typography variant='body2' data-testid='ns-pod-security'>
          {ns.podSecurity ? t(`form.level.${ns.podSecurity}`) : t('security.none')}
        </Typography>
      </DrawerSection>

      {(ns.brick || ns.helmReleases.length > 0 || ns.gitops) && (
        <DrawerSection title={t('managed.title')} icon='ri-tools-line'>
          <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
            {ns.brick && <Typography variant='body2'>{t('managed.brick', { brick: ns.brick })}</Typography>}
            {ns.helmReleases.length > 0 && <Typography variant='body2'>{t('managed.helm', { releases: ns.helmReleases.join(', ') })}</Typography>}
            {ns.gitops && <Typography variant='body2'>{t(`managed.${ns.gitops}`)}</Typography>}
          </Box>
        </DrawerSection>
      )}

      {dialog === 'edit' && (
        <NamespaceDialog
          clusterId={clusterId} initial={ns} onClose={() => setDialog(null)}
          onSaved={(_n, quotaError) => {
            setDialog(null)
            setNotice(quotaError ? t('quotaFailed', { error: quotaError }) : null)
            void load()
            onChanged()
          }}
        />
      )}
      {dialog === 'delete' && (
        <NamespaceDeleteDialog clusterId={clusterId} ns={ns} onClose={() => setDialog(null)} onDeleted={() => { setDialog(null); onDeleted() }} />
      )}
    </Box>
  )
}
