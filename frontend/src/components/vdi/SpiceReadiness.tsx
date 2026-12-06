'use client'

import { useTranslations } from 'next-intl'
import { Accordion, AccordionDetails, AccordionSummary, Box, Chip, Stack, Typography } from '@mui/material'

import CopyButton from './CopyButton'
import { spiceAdvice, type VdiTemplateDisplay } from './types'

type Status = 'ok' | 'fix' | 'unknown'

interface Item {
  key: string
  status: Status
  label: string
  help?: string
  /** Configuration line to put in the template, shown in a fixed font with a copy button. */
  config?: string
  /** Plain value shown instead (the agent to install). */
  value?: string
}

const ICONS: Record<Status, { icon: string; color: string }> = {
  ok: { icon: 'ri-checkbox-circle-fill', color: 'success.main' },
  fix: { icon: 'ri-error-warning-fill', color: 'warning.main' },
  unknown: { icon: 'ri-information-line', color: 'info.main' },
}

/** What a template needs to serve SPICE well, as a collapsible checklist with a status per line. */
export default function SpiceReadiness({ display }: { display: VdiTemplateDisplay | null | undefined }) {
  const t = useTranslations('vdi')
  const advice = spiceAdvice(display)
  const known = !!display
  const check = (bad: boolean): Status => (!known ? 'unknown' : bad ? 'fix' : 'ok')

  // A display that is not QXL needs both settings: one row, one line to paste, one item to count.
  const displayRows: Item[] = known && advice.notQxl
    ? [{ key: 'display', status: 'fix', label: t('dialog.spice.displayMemory'), help: t('dialog.spice.memoryHelp'), config: 'vga: qxl,memory=64' }]
    : [
      { key: 'display', status: check(advice.notQxl), label: t('dialog.spice.display') },
      { key: 'memory', status: check(advice.videoMemory), label: t('dialog.spice.memory'), help: t('dialog.spice.memoryHelp'), config: 'vga: qxl,memory=64' },
    ]

  const items: Item[] = [
    ...displayRows,
    {
      key: 'sound', status: check(advice.noSound), label: t('dialog.spice.sound'),
      help: t('dialog.spice.soundHelp'), config: 'audio0: device=ich9-intel-hda,driver=spice',
    },
    {
      key: 'agent', status: 'unknown', label: t('dialog.spice.agent'),
      help: t('dialog.spice.agentHelp'), value: t('dialog.spice.agentValue'),
    },
  ]
  const toFix = items.filter(i => i.status === 'fix').length

  return (
    <Accordion
      key={toFix > 0 ? 'open' : 'closed'}
      defaultExpanded={toFix > 0}
      disableGutters
      elevation={0}
      variant='outlined'
      data-testid='vdi-spice-readiness'
      sx={{ '&:before': { display: 'none' } }}
    >
      <AccordionSummary expandIcon={<i className='ri-arrow-down-s-line' />}>
        <Stack direction='row' spacing={1} sx={{ alignItems: 'center', width: '100%', pr: 1 }}>
          <Typography variant='body2' sx={{ fontWeight: 500 }}>{t('dialog.spice.title')}</Typography>
          {!known
            ? <Chip size='small' variant='outlined' label={t('dialog.spice.notChecked')} sx={{ ml: 'auto' }} />
            : toFix > 0
              ? <Chip size='small' color='warning' variant='outlined' label={t('dialog.spice.toFix', { count: toFix })} sx={{ ml: 'auto' }} />
              : <Chip size='small' color='success' variant='outlined' label={t('dialog.spice.ready')} sx={{ ml: 'auto' }} />}
        </Stack>
      </AccordionSummary>
      <AccordionDetails sx={{ pt: 0 }}>
        <Stack spacing={1.25}>
          {items.map(i => (
            <Box key={i.key} sx={{ display: 'flex', gap: 1, alignItems: 'flex-start' }}>
              <Box component='i' className={ICONS[i.status].icon} sx={{ color: ICONS[i.status].color, fontSize: 18, mt: '2px' }} />
              <Box sx={{ minWidth: 0, flex: 1 }}>
                <Box sx={{ display: 'flex', gap: 1, alignItems: 'baseline' }}>
                  <Typography variant='body2'>{i.label}</Typography>
                  {i.key !== 'agent' && i.status === 'unknown' && (
                    <Typography variant='caption' sx={{ color: 'text.secondary' }}>{t('dialog.spice.notChecked')}</Typography>
                  )}
                </Box>
                {i.help && <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block' }}>{i.help}</Typography>}
                {i.value && <Typography variant='caption' sx={{ display: 'block' }}>{i.value}</Typography>}
                {i.config && i.status !== 'ok' && (
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                    <Typography component='code' variant='caption' sx={{ fontFamily: 'monospace' }}>{i.config}</Typography>
                    <CopyButton text={i.config} label={t('dialog.spice.copy')} />
                  </Box>
                )}
              </Box>
            </Box>
          ))}
        </Stack>
      </AccordionDetails>
    </Accordion>
  )
}
