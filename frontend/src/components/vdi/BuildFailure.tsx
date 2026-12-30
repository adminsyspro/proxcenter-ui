'use client'

import { useTranslations } from 'next-intl'
import { Box, Typography } from '@mui/material'

import { ErrorText, signalSx } from './PortalFields'
import { buildDetailText, buildRemedyText, type VdiTemplateBuildRow } from './types'

/** Errors for which starting another preparation is not the next thing to do, or whose remedy already says what is. */
const NO_RESTART = ['build_connection_gone', 'build_vdc_gone', 'build_locked_copy', 'build_stopped', 'build_interrupted', 'build_sysprep_timeout', 'build_seal_timeout', 'build_seal_failed']

/** Errors whose detail may be the log of Sysprep. */
const WITH_LOG = ['build_sysprep_failed', 'build_sysprep_limit']

export const hasFailed = (b: VdiTemplateBuildRow) => b.step === 'error' || (!!b.error && b.step !== 'deleting' && b.step !== 'done')

/** Why the preparation of a template failed, and what to do about it. */
export default function BuildFailure({ build: b }: { build: VdiTemplateBuildRow }) {
  const t = useTranslations('vdi')
  /** `log`: what is shown as it came. */
  const detailOf = ({ error, errorDetail }: VdiTemplateBuildRow): { text?: string; log?: string } => {
    if (!error || !errorDetail) return {}
    const text = buildDetailText(t as any, error, errorDetail)
    if (text === null && WITH_LOG.includes(error)) return { log: errorDetail }
    return { text: text ?? t('templates.detailInAudit') }
  }
  if (!b.error) return null
  const { text, log } = detailOf(b)

  return (
    <Box data-testid={`vdi-build-failure-${b.id}`}>
      <Typography variant='body2' sx={[{ fontWeight: 600 }, signalSx('error')]}><ErrorText code={b.error} /></Typography>
      {/* The cause before what to do about it. */}
      {text && <Typography variant='body2' sx={{ color: 'text.secondary' }}>{text}</Typography>}
      <Typography variant='body2' sx={{ color: 'text.secondary' }}>
        {[
          buildRemedyText(t as any, b),
          b.step === 'error' && !NO_RESTART.includes(b.error) && t('templates.restart'),
        ].filter(Boolean).join(' ')}
      </Typography>
      {log && (
        <Box
          component='pre' data-testid={`vdi-build-detail-${b.id}`}
          // It scrolls: reachable from the keyboard.
          tabIndex={0} role='region' aria-label={t('templates.log', { name: b.name })}
          sx={{
            mt: 1, mb: 0, p: 1, maxHeight: 140, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
            fontSize: '0.75rem', border: 1, borderColor: 'divider', borderRadius: 1,
          }}
        >
          {log}
        </Box>
      )}
    </Box>
  )
}
