'use client'

import { Alert, Button, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'

import { quotaLevel, type K8sNodeUsageFigures } from '@/lib/k8s/license/nodeQuota'

/**
 * The K8S add-on usage on the Kubernetes page: from 80 % of the nodes
 * licensed a warning, from 100 % an error saying additions are refused (the
 * clusters already there keep working), with how to raise the quantity.
 * A tenant has no figures: only, when `full`, that the licence is full.
 * Nothing below 80 % or while nothing is known.
 */
export default function K8sNodeQuotaBanner({ figures, full = false, canRaise }: { figures: K8sNodeUsageFigures | null; full?: boolean; canRaise: boolean }) {
  const t = useTranslations('kubernetes.nodeQuota')
  if (!figures) {
    return full
      ? <Alert severity="error" variant="outlined" sx={{ mb: 1.5 }}><Typography variant="body2" component="span">{t('fullNoFigures')}</Typography></Alert>
      : null
  }
  const level = quotaLevel(figures.licensed, figures.used)
  if (level === 'ok') return null
  const values = { used: figures.used, licensed: figures.licensed }

  return (
    <Alert
      severity={level === 'full' ? 'error' : 'warning'}
      variant="outlined"
      sx={{ mb: 1.5, alignItems: 'center' }}
      action={canRaise
        ? <Button color="inherit" size="small" href="/settings?tab=license" sx={{ whiteSpace: 'nowrap' }}>{t('licenseLink')}</Button>
        : undefined}
    >
      <Typography variant="body2" component="span">{level === 'full' ? t('full', values) : t('inUse', values)}</Typography>
      {' '}
      <Typography variant="body2" component="span">{canRaise ? t('raiseAdmin') : t('raiseOther')}</Typography>
    </Alert>
  )
}
