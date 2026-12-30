'use client'
import { Box, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import type { RelatedPod } from '@/lib/k8s/types'
import { kindByApiKind } from '@/lib/k8s/resourceKinds'
import { phaseColor } from '@/lib/k8s/k8sTopologyColors'
import { RELATED_PODS_CAP } from '@/lib/k8s/drawerLimits'
import { KindIcon } from '../KindIcon'

const BAD = '#f44336'

/** The pods of a workload; one opens in the drawer. */
export function RelatedPodsList({ pods, truncated, onOpen }: { pods: RelatedPod[]; truncated?: boolean; onOpen: (p: RelatedPod) => void }) {
  const t = useTranslations('kubernetes.explorer.drawer')
  const kd = kindByApiKind('pod')
  return (
    <Box>
      <Box component="ul" aria-label={t('pods')} sx={{ listStyle: 'none', m: 0, p: 0 }}>
        {pods.map(p => {
          const color = p.reason ? BAD : phaseColor(p.phase)
          return (
            <Box component="li" key={p.name}>
              <Box
                role="button"
                tabIndex={0}
                aria-label={[p.name, p.reason ?? p.phase].join(', ')}
                onClick={() => onOpen(p)}
                onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(p) } }}
                sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 0.4, px: 0.5, borderRadius: 1, cursor: 'pointer', minWidth: 0, '&:hover': { bgcolor: 'action.hover' }, '&:focus-visible': { bgcolor: 'action.hover', outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 } }}
              >
                <Box sx={{ display: 'flex', color: 'text.secondary', flexShrink: 0 }}><KindIcon icon={kd?.icon ?? 'ri-box-3-line'} iconImg={kd?.iconImg} size={14} /></Box>
                <Typography variant="body2" noWrap sx={{ flex: 1, minWidth: 0, fontSize: '0.8rem' }} title={p.name}>{p.name}</Typography>
                <Typography variant="caption" sx={{ color, fontWeight: 600, flexShrink: 0 }}>{p.reason ?? p.phase}</Typography>
                <Typography variant="caption" sx={{ color: 'text.secondary', flexShrink: 0, width: 32, textAlign: 'right' }}>{p.ready}</Typography>
                <Typography variant="caption" sx={{ flexShrink: 0, width: 44, textAlign: 'right', color: p.restarts > 0 ? BAD : 'text.secondary' }} title={t('restarts')}>
                  ↻ {p.restarts}
                </Typography>
                <Box component="i" className="ri-arrow-right-s-line" sx={{ color: 'text.secondary', fontSize: 15, flexShrink: 0 }} />
              </Box>
            </Box>
          )
        })}
      </Box>
      {truncated && <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('podsTruncated', { cap: RELATED_PODS_CAP })}</Typography>}
    </Box>
  )
}
