'use client'
import { useState } from 'react'
import {
  Box, Button, Collapse, Dialog, DialogActions, DialogContent, DialogTitle, Typography,
} from '@mui/material'
import { useTranslations } from 'next-intl'
import type { UpgradeNodeProgress, UpgradeProgress, UpgradeStep } from '@/lib/k8s/upgradeProgress'
import K8sSpinner from '@/components/k8s/K8sSpinner'

const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })

const STEP_ICON: Record<Exclude<UpgradeStep, 'cordoning' | 'draining' | 'installing'>, { icon: string; color: string }> = {
  waiting: { icon: 'ri-time-line', color: 'text.disabled' },
  done: { icon: 'ri-checkbox-circle-line', color: 'success.main' },
  skipped: { icon: 'ri-checkbox-circle-line', color: 'success.main' },
  failed: { icon: 'ri-close-circle-line', color: 'error.main' },
}

function StepIcon({ step }: { step: UpgradeStep }) {
  if (step === 'cordoning' || step === 'draining' || step === 'installing') return <K8sSpinner size={16} />
  const { icon, color } = STEP_ICON[step]
  return <Box component='i' className={icon} aria-hidden sx={{ fontSize: 16, color, display: 'block' }} />
}

function NodeRow({ node, target }: { node: UpgradeNodeProgress; target: string }) {
  const t = useTranslations('kubernetes.upgrade.details')
  const active = node.step === 'cordoning' || node.step === 'draining' || node.step === 'installing'
  return (
    <Box
      data-testid='upgrade-node' data-step={node.step}
      sx={{ display: 'grid', gridTemplateColumns: '16px minmax(0, 1.4fr) minmax(0, 1fr) minmax(0, 1.6fr) auto', alignItems: 'center', columnGap: 1.5, py: 0.75 }}
    >
      <StepIcon step={node.step} />
      <Typography variant='body2' noWrap sx={{ fontWeight: active ? 600 : 400 }}>{node.name}</Typography>
      <Typography variant='body2' sx={{ color: 'text.secondary' }} noWrap>{t(`role.${node.role}`)}</Typography>
      <Typography variant='body2' sx={{ color: node.step === 'failed' ? 'error.main' : node.step === 'waiting' ? 'text.secondary' : 'text.primary' }} noWrap>
        {t(`step.${node.step}`, { version: target })}
      </Typography>
      <Typography variant='caption' sx={{ color: 'text.secondary', fontVariantNumeric: 'tabular-nums' }}>
        {node.at ? (active ? t('since', { time: time(node.at) }) : time(node.at)) : ''}
      </Typography>
    </Box>
  )
}

/** The upgrade node by node, and its journal, as the orchestrator writes it. */
export function UpgradeDetailsDialog({ upgrade, onClose }: { upgrade: UpgradeProgress; onClose: () => void }) {
  const t = useTranslations('kubernetes.upgrade.details')
  const [journal, setJournal] = useState(upgrade.nodes.length === 0)
  const passed = upgrade.nodes.filter(n => n.step === 'done' || n.step === 'skipped').length
  const target = upgrade.target ?? ''
  return (
    <Dialog open onClose={onClose} maxWidth='md' fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'baseline', gap: 2 }}>
        <Box component='span' sx={{ flex: 1 }}>{t('title', { from: upgrade.from ?? '?', target })}</Box>
        {upgrade.nodes.length > 0 && (
          <Typography component='span' variant='body2' sx={{ color: 'text.secondary' }}>{t('count', { done: passed, total: upgrade.nodes.length })}</Typography>
        )}
      </DialogTitle>
      <DialogContent>
        <Typography variant='caption' component='div' sx={{ color: 'text.secondary', mb: 1 }}>
          {upgrade.endedAt ? t('ran', { start: time(upgrade.startedAt), end: time(upgrade.endedAt) }) : t('started', { start: time(upgrade.startedAt) })}
        </Typography>
        {upgrade.nodes.length > 0 && (
          <Box sx={{ '& > div + div': { borderTop: '1px solid', borderColor: 'divider' } }}>
            {upgrade.nodes.map(node => <NodeRow key={node.name} node={node} target={target} />)}
          </Box>
        )}
        <Button
          size='small' onClick={() => setJournal(j => !j)} sx={{ mt: 1.5, px: 0.5 }}
          startIcon={<i className={journal ? 'ri-arrow-down-s-line' : 'ri-arrow-right-s-line'} />}
        >
          {t('journal', { count: upgrade.lines.length })}
        </Button>
        <Collapse in={journal}>
          <Box
            data-testid='upgrade-journal'
            sx={{ mt: 0.5, p: 1.25, borderRadius: 1, bgcolor: 'action.hover', maxHeight: 280, overflow: 'auto' }}
          >
            {upgrade.lines.map((l, i) => (
              <Box key={`${l.createdAt}-${i}`} sx={{ display: 'flex', gap: 1.5, py: 0.25 }}>
                <Typography variant='caption' sx={{ color: 'text.secondary', flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>{time(l.createdAt)}</Typography>
                <Typography variant='caption' sx={{ color: l.level === 'error' ? 'error.main' : l.level === 'warn' ? 'warning.main' : 'text.primary', wordBreak: 'break-word' }}>
                  {l.message}
                </Typography>
              </Box>
            ))}
          </Box>
        </Collapse>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('close')}</Button>
      </DialogActions>
    </Dialog>
  )
}

/** The "Details" link of the upgrade banners. */
export function UpgradeDetailsLink({ onOpen }: { onOpen: () => void }) {
  const t = useTranslations('kubernetes.upgrade.details')
  return (
    <Button size='small' onClick={onOpen} sx={{ py: 0, minWidth: 0 }} startIcon={<i className='ri-list-check-2' />}>
      {t('open')}
    </Button>
  )
}
