'use client'

import { Box, Typography } from '@mui/material'

/** Label column: every control starts at the same place. */
export const LABEL_WIDTH = 190

/** An icon of a form row or a menu entry: a Remix class, or an image path. */
export function RowIcon({ icon, size = 16 }: { icon: string; size?: number }) {
  if (icon.startsWith('/')) return <Box component='img' src={icon} alt='' sx={{ width: size, height: size, flexShrink: 0, objectFit: 'contain' }} />
  return <Box component='i' className={icon} sx={{ fontSize: size, flexShrink: 0, opacity: 0.7 }} />
}

/** One setting per line: icon and label on the left, the control aligned with its neighbours. */
export function FormRow({ icon, label, children, top }: { icon?: string; label: string; children: React.ReactNode; top?: boolean }) {
  return (
    <Box sx={{ display: 'flex', alignItems: top ? 'flex-start' : 'center', gap: 2, minHeight: 40 }}>
      <Box sx={{ width: LABEL_WIDTH, flexShrink: 0, display: 'flex', alignItems: 'center', gap: 1, pt: top ? 1 : 0 }}>
        {icon && <RowIcon icon={icon} />}
        <Typography variant='body2'>{label}</Typography>
      </Box>
      <Box sx={{ flex: 1, minWidth: 0 }}>{children}</Box>
    </Box>
  )
}

/** A menu entry with its icon. */
export function IconLabel({ icon, label }: { icon: string; label: string }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
      <RowIcon icon={icon} />
      <Box component='span' sx={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{label}</Box>
    </Box>
  )
}

/** Icons of the rows and kinds the registry screens show. */
export const ICONS = {
  name: 'ri-price-tag-line',
  kind: 'ri-shapes-line',
  url: 'ri-links-line',
  host: 'ri-server-line',
  namespace: 'ri-folder-user-line',
  user: 'ri-user-line',
  secret: 'ri-lock-password-line',
  ca: 'ri-shield-keyhole-line',
  insecure: 'ri-shield-cross-line',
  cluster: '/images/kubernetes-logo.svg',
  k8sNamespace: 'ri-stack-line',
  pullSecret: 'ri-key-2-line',
  serviceAccount: 'ri-user-settings-line',
  repository: 'ri-box-3-line',
  tag: 'ri-price-tag-3-line',
} as const

/** Icons of the workload kinds, as the cluster explorer shows them. */
export const WORKLOAD_ICON: Record<string, string> = {
  deployment: 'ri-rocket-line',
  statefulset: 'ri-database-2-line',
  daemonset: 'ri-loop-left-line',
  cronjob: 'ri-timer-line',
  job: 'ri-play-circle-line',
}
