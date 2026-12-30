'use client'

import { useLocale, useTranslations } from 'next-intl'
import { Box, IconButton, Table, TableBody, TableCell, TableHead, TableRow, Tooltip, Typography } from '@mui/material'

import { hasFailed } from './BuildFailure'
import { OneLine, ROWS_SX } from './OneLine'
import { isUpdating, sizeKey, STATE_ICONS, useStepText } from './templateParts'
import type { VdiTemplateRow, VdiTemplateVersion } from './types'

/** The versions of a template, the newest first, that being prepared too. */
export default function TemplateVersions({ template, onDelete }: { template: VdiTemplateRow; onDelete: (version: VdiTemplateVersion) => void }) {
  const t = useTranslations('vdi')
  const locale = useLocale()
  const stepText = useStepText()
  const { versions, pools } = template
  const readyCount = versions.filter(v => v.step === 'done').length

  const usedBy = (v: VdiTemplateVersion) => {
    const { servers } = v
    const desktops = v.desktops - servers
    if (v.desktops > 0) return [servers > 0 && t(sizeKey('apps'), { count: servers }), desktops > 0 && t(sizeKey('persistent'), { count: desktops })].filter(Boolean).join(', ')
    // A pool that has no desktop yet, or that is about to have this version.
    return pools.filter(p => p.version === v.version || (isUpdating(p) && p.update?.version === v.version)).map(p => p.name).join(', ') || '-'
  }
  const kept = (v: VdiTemplateVersion) => {
    if (v.step !== 'done') return null
    if (usedBy(v) !== '-') return t('templates.versionUsed')
    return readyCount === 1 ? t('templates.versionOnly') : null
  }
  /** What there is to say of it instead of its note. */
  const stateOf = (v: VdiTemplateVersion) => {
    if (v.step !== 'done') return { text: stepText(v), tone: hasFailed(v) ? 'error' : 'progress' } as const
    return v.presence === 'gone' ? { text: t('templates.gone'), tone: 'warning' } as const : null
  }

  return (
    <Table size='small' sx={{ ...ROWS_SX, minWidth: 560 }}>
      <TableHead>
        <TableRow>
          <TableCell sx={{ width: '16%' }}>{t('templates.versionLabel')}</TableCell>
          <TableCell sx={{ width: '16%' }}>{t('templates.date')}</TableCell>
          <TableCell>{t('templates.note')}</TableCell>
          <TableCell sx={{ width: '20%' }}>{t('templates.usedBy')}</TableCell>
          <TableCell sx={{ width: 64 }} />
        </TableRow>
      </TableHead>
      <TableBody>
        {versions.map(v => {
          const state = stateOf(v)
          const why = kept(v)
          const used = usedBy(v)

          return (
            <TableRow key={v.id} data-testid={`vdi-version-${v.id}`}>
              <TableCell><Typography variant='body2' noWrap sx={{ fontWeight: 600 }}>{t('templates.version', { version: v.version })}</Typography></TableCell>
              <TableCell><Typography variant='body2' noWrap>{v.finishedAt ? new Date(v.finishedAt).toLocaleDateString(locale) : '-'}</Typography></TableCell>
              <TableCell>
                {state ? (
                  <OneLine>
                    <Box component='i' aria-hidden className={STATE_ICONS[state.tone][0]} sx={{ fontSize: 16, flexShrink: 0, color: STATE_ICONS[state.tone][1] }} />
                    <Typography variant='body2' noWrap title={state.text}>{state.text}</Typography>
                  </OneLine>
                ) : <Typography variant='body2' noWrap title={v.note ?? undefined}>{v.note || '-'}</Typography>}
              </TableCell>
              <TableCell><Typography variant='body2' noWrap title={used}>{used}</Typography></TableCell>
              <TableCell align='right'>
                <Tooltip title={why ?? t('templates.delete')} describeChild={!!why}>
                  {/* A disabled button hears no pointer. */}
                  <span>
                    <IconButton size='small' aria-label={t('templates.deleteVersionTitle', { version: v.version, name: template.name })} disabled={!!why || v.step === 'deleting'} onClick={() => onDelete(v)}>
                      <i className='ri-delete-bin-line' />
                    </IconButton>
                  </span>
                </Tooltip>
              </TableCell>
            </TableRow>
          )
        })}
      </TableBody>
    </Table>
  )
}
