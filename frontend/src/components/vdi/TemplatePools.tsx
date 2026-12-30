'use client'

import { useLocale, useTranslations } from 'next-intl'
import { Alert, Box, Button, LinearProgress, Table, TableBody, TableCell, TableHead, TableRow, Typography } from '@mui/material'

import { OneLine, ROWS_SX } from './OneLine'
import { RefusalText } from './PortalFields'
import { isBehind, isUpdating, sizeKey, versionsFor } from './templateParts'
import { machineOf, type VdiPoolUpdate, type VdiTemplatePool, type VdiTemplateRow } from './types'

/** What the update of a pool is at. */
function UpdateState({ update: u }: { update: VdiPoolUpdate }) {
  const t = useTranslations('vdi')
  const locale = useLocale()
  const { done, total, waitsFor, startAt } = u
  if (u.state === 'stopped') return <Typography variant='body2' noWrap sx={{ color: 'error.main' }}>{t('templates.updates.stopped', { done, total })}</Typography>
  // eslint-disable-next-line react-hooks/purity -- the list is read again every 30 seconds
  if (u.state === 'scheduled' && new Date(startAt).getTime() > Date.now()) {
    const text = t('templates.updates.planned', { date: new Date(startAt).toLocaleString(locale, { dateStyle: 'short', timeStyle: 'short' }) })
    return <Typography variant='body2' noWrap title={text} sx={{ color: 'warning.main' }}>{text}</Typography>
  }
  if (u.state === 'scheduled' || total === 0) return <Typography variant='body2' noWrap>{t('templates.updates.starting')}</Typography>
  const text = [t('templates.updates.progress', { done, total }), waitsFor > 0 && t('templates.updates.waits', { count: waitsFor })].filter(Boolean).join(', ')

  return (
    <OneLine>
      <LinearProgress variant='determinate' value={100 * done / total} aria-hidden sx={{ width: 64, flexShrink: 0, borderRadius: 1, mr: 1 }} />
      <Typography variant='body2' noWrap title={text}>{text}</Typography>
    </OneLine>
  )
}

interface Props {
  template: VdiTemplateRow
  onUpdate: (pool: VdiTemplatePool) => void
  onCancel: (pool: VdiTemplatePool) => void
}

/** The pools made from a template, each with its version and what its update is at. */
export default function TemplatePools({ template, onUpdate, onCancel }: Props) {
  const t = useTranslations('vdi')
  if (template.pools.length === 0) return <Typography variant='body2' sx={{ p: 4, color: 'text.secondary' }}>{t('pools.empty')}</Typography>
  // One made by hand has none.
  const versioned = template.version !== null

  const action = (p: VdiTemplatePool) => {
    if (isUpdating(p)) return <Button size='small' color='inherit' aria-label={t('templates.updates.cancelOf', { name: p.name })} onClick={() => onCancel(p)}>{t('common.cancel')}</Button>
    const behind = isBehind(template, p)
    return (
      <Button
        size='small' variant={behind ? 'outlined' : 'text'} color={behind ? 'primary' : 'inherit'} disabled={versionsFor(template, p).length === 0}
        aria-label={t(behind ? 'templates.updates.actionOf' : 'templates.updates.changeOf', { name: p.name })} onClick={() => onUpdate(p)}
      >
        {t(behind ? 'templates.updates.action' : 'templates.updates.change')}
      </Button>
    )
  }

  return (
    <Table size='small' sx={{ ...ROWS_SX, minWidth: versioned ? 680 : 420 }}>
      <TableHead>
        <TableRow>
          <TableCell sx={{ width: '24%' }}>{t('common.pool')}</TableCell>
          {!versioned && <TableCell sx={{ width: '26%' }}>{t('pools.type')}</TableCell>}
          <TableCell sx={{ width: versioned ? '14%' : '24%' }}>{t('templates.size')}</TableCell>
          {versioned && <TableCell sx={{ width: '14%' }}>{t('templates.versionLabel')}</TableCell>}
          <TableCell>{t('pools.status')}</TableCell>
          {versioned && <TableCell sx={{ width: 172 }} />}
        </TableRow>
      </TableHead>
      <TableBody>
        {template.pools.map(p => (
          <TableRow key={p.id} data-testid={`vdi-template-pool-${p.id}`}>
            <TableCell>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, minWidth: 0 }}>
                <i className={p.type === 'apps' ? 'ri-apps-2-line' : 'ri-macbook-line'} style={{ fontSize: 16, opacity: 0.8, flexShrink: 0 }} />
                <Typography variant='body2' noWrap title={p.name} sx={{ fontWeight: 600 }}>{p.name}</Typography>
              </Box>
            </TableCell>
            {!versioned && <TableCell><Typography variant='body2' noWrap>{t(p.type === 'apps' ? 'pools.types.apps' : 'pools.types.persistent')}</Typography></TableCell>}
            <TableCell><Typography variant='body2' noWrap>{t(sizeKey(p.type), { count: p.total })}</Typography></TableCell>
            {versioned && (
              <TableCell>
                <Typography variant='body2' noWrap sx={isBehind(template, p) ? { color: 'warning.main', fontWeight: 600 } : undefined}>{p.version === null ? '-' : t('templates.version', { version: p.version })}</Typography>
              </TableCell>
            )}
            <TableCell>
              {p.update ? <UpdateState update={p.update} /> : <Typography variant='body2' noWrap>{t(p.enabled ? 'pools.enabled' : 'pools.disabled')}</Typography>}
            </TableCell>
            {versioned && <TableCell align='right' sx={{ whiteSpace: 'nowrap' }}>{action(p)}</TableCell>}
          </TableRow>
        ))}
      </TableBody>
    </Table>
  )
}

/** Why the updates that stopped did, under the table: a cell is too narrow for it. */
export function StoppedUpdates({ pools }: { pools: VdiTemplatePool[] }) {
  return pools.filter(p => p.update?.state === 'stopped' && p.update.error).map(p => (
    <Alert key={p.id} severity='error' sx={{ mt: 2 }} data-testid={`vdi-update-stopped-${p.id}`}>
      <Typography variant='body2' sx={{ fontWeight: 600 }}>{p.name}</Typography>
      <RefusalText code={p.update!.error!} about={machineOf(p)} />
    </Alert>
  ))
}
