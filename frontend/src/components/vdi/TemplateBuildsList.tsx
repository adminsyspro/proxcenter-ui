'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import {
  Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, Table, TableBody, TableCell, TableHead, TableRow, Tooltip, Typography,
} from '@mui/material'

import GuestOsLogo from '@/components/ui/GuestOsLogo'

import { GuestCell, NodeCell } from './glyphCells'
import ListState from './ListState'
import { ROWS_SX } from './OneLine'
import { ErrorText, signalSx } from './PortalFields'
import { buildDetailText, buildRemedyText, type VdiList, type VdiTemplateBuildRow } from './types'

/** Errors for which starting another preparation is not the next thing to do, or whose remedy already says what is. */
const NO_RESTART = ['build_connection_gone', 'build_vdc_gone', 'build_locked_copy', 'build_stopped', 'build_interrupted', 'build_sysprep_timeout', 'build_seal_timeout', 'build_seal_failed']

/** Errors after which ProxCenter may leave the copy alone: the confirmation must not promise it is destroyed. */
const COPY_MAY_STAY: Record<string, string> = {
  build_connection_gone: 'templates.deleteUnreachable',
  build_copy_missing: 'templates.deleteUnrecognised',
  build_interrupted: 'templates.deleteUnrecognised',
}

/** Errors whose detail may be the log of Sysprep. */
const WITH_LOG = ['build_sysprep_failed', 'build_sysprep_limit']
const SYSTEMS = ['windows', 'windows_server', 'linux'] as const

export const hasFailed = (b: VdiTemplateBuildRow) => b.step === 'error' || (!!b.error && b.step !== 'deleting')

/** The templates being prepared (roadmap#285): their step, and why one failed. */
export default function TemplateBuildsList({ builds, onDelete }: { builds: VdiList<VdiTemplateBuildRow>; onDelete: (build: VdiTemplateBuildRow) => void }) {
  const t = useTranslations('vdi')
  const [toDelete, setToDelete] = useState<VdiTemplateBuildRow | null>(null)
  const done = toDelete?.step === 'done'

  // With an error the build has failed, even while its copy is still being stopped. A step
  // this screen does not know yet is still something under way.
  const stepText = ({ step, error }: VdiTemplateBuildRow) => {
    const shown = error && step !== 'deleting' ? 'error' : step
    return t.has(`templates.steps.${shown}`) ? t(`templates.steps.${shown}`) : t('templates.inProgress')
  }
  const systemText = (system: string | null) => {
    const known = SYSTEMS.find(s => s === system)
    return known ? t(`templates.types.${known}`) : '-'
  }
  /** `log`: what is shown as it came. */
  const detailOf = ({ error, errorDetail }: VdiTemplateBuildRow): { text?: string; log?: string } => {
    if (!error || !errorDetail) return {}
    const text = buildDetailText(t as any, error, errorDetail)
    if (text === null && WITH_LOG.includes(error)) return { log: errorDetail }
    return { text: text ?? t('templates.detailInAudit') }
  }
  if (typeof builds === 'string') return <ListState state={builds} />

  if (builds.length === 0) {
    return <Typography variant='body2' sx={{ py: 4, textAlign: 'center', color: 'text.secondary' }}>{t('templates.empty')}</Typography>
  }

  return (
    <>
      <Table size='small' sx={ROWS_SX}>
        <TableHead>
          <TableRow>
            <TableCell sx={{ width: '22%' }}>{t('templates.name')}</TableCell>
            <TableCell sx={{ width: '16%' }}>{t('templates.type')}</TableCell>
            <TableCell sx={{ width: '22%' }}>{t('templates.source')}</TableCell>
            <TableCell sx={{ width: '12%' }}>{t('desktops.node')}</TableCell>
            <TableCell>{t('templates.step')}</TableCell>
            <TableCell sx={{ width: 56 }} />
          </TableRow>
        </TableHead>
        <TableBody>
          {builds.map(b => [
            <TableRow key={b.id} hover data-testid={`vdi-build-${b.id}`}>
              <TableCell sx={b.error ? { borderBottom: 0 } : undefined}>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
                  {/* As the inventory shows a template: without a power. */}
                  <i className='ri-file-copy-line' style={{ fontSize: 16, opacity: 0.8, flexShrink: 0 }} />
                  <Typography variant='body2' noWrap title={b.name} sx={{ fontWeight: 600 }}>{b.name}</Typography>
                </Box>
              </TableCell>
              <TableCell sx={b.error ? { borderBottom: 0 } : undefined}>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
                  {b.system && <GuestOsLogo guestOs={b.system} />}
                  <Typography variant='body2' noWrap>{systemText(b.system)}</Typography>
                </Box>
              </TableCell>
              <TableCell sx={b.error ? { borderBottom: 0 } : undefined}>
                <GuestCell name={b.source?.name} vmid={b.sourceVmid} power={b.source?.power} />
              </TableCell>
              <TableCell sx={b.error ? { borderBottom: 0 } : undefined}>
                <NodeCell node={b.source?.node ?? b.sourceNode} power={b.source?.power} />
              </TableCell>
              <TableCell sx={b.error ? { borderBottom: 0 } : undefined}>
                <Typography variant='body2' noWrap title={stepText(b)} sx={{ color: hasFailed(b) ? 'error.main' : 'text.primary' }}>{stepText(b)}</Typography>
              </TableCell>
              <TableCell align='right' sx={b.error ? { borderBottom: 0 } : undefined}>
                <Tooltip title={t('templates.delete')}>
                  <span>
                    <IconButton size='small' aria-label={t('templates.delete')} disabled={b.step === 'deleting'} onClick={() => setToDelete(b)}>
                      <i className='ri-delete-bin-line' />
                    </IconButton>
                  </span>
                </Tooltip>
              </TableCell>
            </TableRow>,
            b.error && (
              <TableRow key={`${b.id}-failure`}>
                <TableCell colSpan={6} sx={{ pt: 0 }} data-testid={`vdi-build-failure-${b.id}`}>
                  <Typography variant='body2' sx={[{ fontWeight: 600 }, signalSx('error')]}><ErrorText code={b.error} /></Typography>
                  {/* The cause before what to do about it. */}
                  {detailOf(b).text && <Typography variant='body2' sx={{ color: 'text.secondary' }}>{detailOf(b).text}</Typography>}
                  <Typography variant='body2' sx={{ color: 'text.secondary' }}>
                    {[
                      buildRemedyText(t as any, b),
                      b.step === 'error' && !NO_RESTART.includes(b.error) && t('templates.restart'),
                    ].filter(Boolean).join(' ')}
                  </Typography>
                  {detailOf(b).log && (
                    <Box
                      component='pre' data-testid={`vdi-build-detail-${b.id}`}
                      // It scrolls: reachable from the keyboard.
                      tabIndex={0} role='region' aria-label={t('templates.log', { name: b.name })}
                      sx={{
                        mt: 1, mb: 0, p: 1, maxHeight: 140, overflow: 'auto', whiteSpace: 'pre-wrap', wordBreak: 'break-word',
                        fontSize: '0.75rem', border: 1, borderColor: 'divider', borderRadius: 1,
                      }}
                    >
                      {detailOf(b).log}
                    </Box>
                  )}
                </TableCell>
              </TableRow>
            ),
          ])}
        </TableBody>
      </Table>

      <Dialog open={!!toDelete} onClose={() => setToDelete(null)} maxWidth='xs' fullWidth>
        <DialogTitle>{toDelete ? t(done ? 'templates.forgetTitle' : 'templates.deleteTitle', { name: toDelete.name }) : ''}</DialogTitle>
        <DialogContent sx={{ pt: '20px !important' }}>
          <Typography variant='body2'>{t(done ? 'templates.deleteDone' : COPY_MAY_STAY[toDelete?.error ?? ''] ?? 'templates.deleteCopy')}</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setToDelete(null)}>{t('common.cancel')}</Button>
          <Button
            color={done ? 'primary' : 'error'}
            variant='contained'
            onClick={() => {
              if (toDelete) onDelete(toDelete)
              setToDelete(null)
            }}
          >
            {t(done ? 'templates.forget' : 'templates.delete')}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  )
}
