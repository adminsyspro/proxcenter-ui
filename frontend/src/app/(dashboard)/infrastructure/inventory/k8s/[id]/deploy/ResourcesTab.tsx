'use client'
import { Alert, Box, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import { quotaCountsRequests, type QuotaRoom, type QuotaUse } from '@/lib/k8s/forms/deployment'
import { quotaMeasure, quotaQuantityText } from '@/lib/k8s/quotaDetail'
import { TabPanel, TextRow } from './fields'
import type { TabProps } from './types'

const SHOWN = ['requests.cpu', 'cpu', 'requests.memory', 'memory', 'pods'] as const

/** What a quota line counts, as the form names it. */
function roomKey(resource: string): keyof QuotaRoom {
  const measure = quotaMeasure(resource)
  return measure === 'cpu' || measure === 'memory' ? measure : 'pods'
}

/** The quotas of the namespace that count what the form asks for: used over hard. */
function QuotaLines({ quotas }: { quotas: QuotaUse[] }) {
  const t = useTranslations('kubernetes.deployForm')
  const lines = quotas.flatMap(q => SHOWN.filter(r => q.hard[r] !== undefined).map(r => ({ quota: q.name, resource: r, used: q.used[r] ?? '0', hard: q.hard[r] })))
  if (!lines.length) return null
  return (
    <Box data-testid='deploy-quota' sx={{ border: 1, borderColor: 'divider', borderRadius: 1, px: 1.5, py: 1 }}>
      <Typography variant='body2' sx={{ fontWeight: 600, mb: 0.5 }}>{t('quota.title')}</Typography>
      {lines.map(l => (
        <Typography key={`${l.quota}/${l.resource}`} variant='body2' sx={{ color: 'text.secondary' }}>
          {t(`quota.resource.${roomKey(l.resource)}`)} : {t('quota.used', { used: quotaQuantityText(l.resource, l.used), hard: quotaQuantityText(l.resource, l.hard) })}
        </Typography>
      ))}
    </Box>
  )
}

/** What a container asks of its node and may take at most, next to what the namespace's quota still leaves. */
export function ResourcesTab({ form, set, err, options, shortfall }: TabProps & { shortfall: (keyof QuotaRoom)[] }) {
  const t = useTranslations('kubernetes.deployForm')
  const quotas = options?.namespace?.quotas ?? []
  const field = (key: keyof typeof form.resources, icon: string, placeholder: string) => (
    <TextRow icon={icon} label={t(`resources.${key}`)} value={form.resources[key]} onChange={v => set({ resources: { ...form.resources, [key]: v.trim() } })} error={err(`resources.${key}`)} placeholder={placeholder} width={200} />
  )
  return (
    <TabPanel testId='deploy-tab-resources'>
      <Typography variant='body2' sx={{ color: 'text.secondary' }}>{quotaCountsRequests(quotas) ? t('resources.introQuota') : t('resources.intro')}</Typography>
      {field('cpuRequest', 'ri-cpu-line', '100m')}
      {field('memoryRequest', 'ri-database-2-line', '128Mi')}
      {field('cpuLimit', 'ri-cpu-line', '500m')}
      {field('memoryLimit', 'ri-database-2-line', '256Mi')}
      <QuotaLines quotas={quotas} />
      {shortfall.length > 0 && (
        <Alert severity='error' data-testid='deploy-quota-shortfall'>
          {t('quota.shortfall', { list: shortfall.map(k => t(`quota.resource.${k}`)).join(', ') })}
        </Alert>
      )}
    </TabPanel>
  )
}
