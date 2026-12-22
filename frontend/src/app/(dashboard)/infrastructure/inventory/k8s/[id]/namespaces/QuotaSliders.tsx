'use client'
import { Box, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import { SizeSlider, formatCores, formatMemory } from '@/components/k8s/SizeSlider'
import { DEFAULT_REQUESTS } from '@/lib/k8s/namespaces/spec'

const QUOTA_CORES_MARKS = [1, 2, 4, 8, 16, 32, 64]
const QUOTA_MEMORY_MARKS = [512, 1024, 2048, 4096, 8192, 16384, 32768, 65536]
const QUOTA_PODS_MARKS = [10, 20, 50, 100, 200, 500]
/** Label column of the quota sliders, inside the quota row. */
const QUOTA_LABEL_WIDTH = 80

export interface QuotaValue { cores: number; memoryMiB: number; pods: number }

/** A namespace quota as whole cores, MiB and pods on sliders: a namespace's, or the one a project gives its namespaces. */
export function QuotaSliders({ value, onChange, testId }: { value: QuotaValue; onChange: (v: QuotaValue) => void; testId?: string }) {
  const t = useTranslations('kubernetes.namespaces.form')
  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, mt: 0.5 }} data-testid={testId}>
      <SizeSlider labelWidth={QUOTA_LABEL_WIDTH} label={t('cpu')} value={value.cores} min={1} marks={QUOTA_CORES_MARKS} unit='vCPU' onChange={cores => onChange({ ...value, cores })} formatValue={formatCores} />
      <SizeSlider labelWidth={QUOTA_LABEL_WIDTH} label={t('memory')} value={value.memoryMiB} min={128} marks={QUOTA_MEMORY_MARKS} unit='MB' onChange={memoryMiB => onChange({ ...value, memoryMiB })} formatValue={formatMemory} />
      <SizeSlider labelWidth={QUOTA_LABEL_WIDTH} label={t('pods')} value={value.pods} min={1} marks={QUOTA_PODS_MARKS} onChange={pods => onChange({ ...value, pods })} formatValue={v => t('podsValue', { count: v })} />
      <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('quotaHelp', { cpu: DEFAULT_REQUESTS.cpu, memory: DEFAULT_REQUESTS.memory })}</Typography>
    </Box>
  )
}
