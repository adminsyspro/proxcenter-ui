'use client'
import { Box, Chip, Drawer, IconButton, Tooltip, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import type { Application, AppInstance, AppWorkload } from '@/lib/k8s/applications/model'
import type { K8sResourceKind, ResourceListItem } from '@/lib/k8s/types'
import { Line } from '../SummaryLine'
import { HealthDot, SourceIcon, WorkloadIcon } from './applicationsUi'

const LABEL_WIDTH = 120

function WorkloadRow({ w, onOpen }: { w: AppWorkload; onOpen: (w: AppWorkload) => void }) {
  const t = useTranslations('kubernetes.applications')
  return (
    <Box
      role="button"
      tabIndex={0}
      aria-label={[w.name, t(`kind.${w.kind}`)].join(', ')}
      onClick={() => onOpen(w)}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(w) } }}
      sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 0.5, px: 0.75, borderRadius: 1, cursor: 'pointer', '&:hover, &:focus-visible': { bgcolor: 'action.hover', outline: 'none' } }}
    >
      <WorkloadIcon kind={w.kind} />
      <Typography variant="body2" noWrap sx={{ fontWeight: 600, minWidth: 0 }} title={w.name}>{w.name}</Typography>
      <Typography variant="caption" color="text.secondary" noWrap sx={{ flex: 1 }}>{t(`kind.${w.kind}`)}</Typography>
      {w.version && <Typography variant="caption" color="text.secondary" noWrap>{w.version}</Typography>}
      {w.desired > 0 && <Typography variant="body2" sx={{ fontWeight: 600 }}>{w.ready}/{w.desired}</Typography>}
      <HealthDot health={w.health} />
      <Box component="i" className="ri-arrow-right-s-line" sx={{ color: 'text.secondary', fontSize: 16 }} />
    </Box>
  )
}

function InstanceBlock({ inst, onOpenWorkload, onOpenView }: {
  inst: AppInstance
  onOpenWorkload: (w: AppWorkload) => void
  onOpenView: (view: 'helm' | 'gitops', namespace: string) => void
}) {
  const t = useTranslations('kubernetes.applications')
  const ref = inst.sourceRef
  // The link shows the releases or GitOps objects of the namespace holding the source.
  const view = ref?.tool === 'helm' ? 'helm' : 'gitops'
  const linkNamespace = ref?.namespace ?? inst.namespace
  const linkLabel = ref ? t(`openSource.${view}`, { namespace: linkNamespace }) : ''
  return (
    <Box sx={{ border: '1px solid', borderColor: 'divider', borderRadius: 1, p: 1.25, display: 'flex', flexDirection: 'column', gap: 0.5 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
        <HealthDot health={inst.health} />
        <Box component="i" className="ri-stack-line" sx={{ fontSize: 15, opacity: 0.75 }} />
        <Typography variant="body2" sx={{ fontWeight: 700 }} noWrap>{inst.namespace}</Typography>
        {inst.env && <Chip size="small" variant="outlined" label={inst.env} />}
        <Box sx={{ flex: 1 }} />
        {ref && (
          <Tooltip title={linkLabel}>
            <IconButton size="small" aria-label={linkLabel} onClick={() => onOpenView(view, linkNamespace)}>
              <SourceIcon source={ref.tool} size={15} />
            </IconButton>
          </Tooltip>
        )}
      </Box>
      {inst.workloads.map(w => <WorkloadRow key={`${w.kind}/${w.name}`} w={w} onOpen={onOpenWorkload} />)}
    </Box>
  )
}

/** An application's instances and workloads; a workload opens in the resource drawer. */
export function ApplicationDrawer({ app, onClose, onOpenResource, onOpenView }: {
  app: Application | null
  onClose: () => void
  onOpenResource: (kind: K8sResourceKind, item: ResourceListItem) => void
  onOpenView: (view: 'helm' | 'gitops', namespace: string) => void
}) {
  const t = useTranslations('kubernetes.applications')
  const openWorkload = (w: AppWorkload) =>
    onOpenResource(w.kind as K8sResourceKind, { kind: w.kind, name: w.name, namespace: w.namespace, uid: w.uid, createdAt: '', summary: {} })
  return (
    <Drawer
      anchor="right"
      open={!!app}
      onClose={onClose}
      PaperProps={{ role: 'dialog', 'aria-label': app?.name ?? '', sx: { width: 520, p: 2, height: 'calc(100% - var(--taskbar-height, 0px))' } } as object}
    >
      {app && (
        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5 }}>
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <SourceIcon source={app.source} size={18} />
            <Typography variant="h6" noWrap sx={{ flex: 1, minWidth: 0 }}>{app.name}</Typography>
            <Chip size="small" label={t(`health.${app.health}`)} icon={<HealthDot health={app.health} />} variant="outlined" sx={{ pl: 0.75 }} />
            <IconButton size="small" aria-label={t('close')} onClick={onClose}><i className="ri-close-line" /></IconButton>
          </Box>
          <Box>
            <Line icon="ri-git-repository-line" label={t('col.source')} labelWidth={LABEL_WIDTH}><Typography variant="body2">{t(`source.${app.source}`)}</Typography></Line>
            <Line icon="ri-shape-line" label={t('col.class')} labelWidth={LABEL_WIDTH}><Typography variant="body2">{t(`class.${app.class}`)}</Typography></Line>
            <Line icon="ri-checkbox-circle-line" label={t('col.ready')} labelWidth={LABEL_WIDTH}><Typography variant="body2">{app.desired > 0 ? `${app.ready}/${app.desired}` : '-'}</Typography></Line>
            <Line icon="ri-price-tag-3-line" label={t('col.version')} labelWidth={LABEL_WIDTH}><Typography variant="body2">{app.versions.join(', ') || '-'}</Typography></Line>
          </Box>
          <Typography sx={{ fontSize: '0.8125rem', fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.4, opacity: 0.8 }}>
            {t('instancesTitle', { count: app.instances.length })}
          </Typography>
          {app.instances.map(inst => <InstanceBlock key={inst.namespace} inst={inst} onOpenWorkload={openWorkload} onOpenView={onOpenView} />)}
        </Box>
      )}
    </Drawer>
  )
}
