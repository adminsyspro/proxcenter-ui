'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import { Box, Switch, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Tooltip, Typography } from '@mui/material'

import AppIcon from './AppIcon'
import { RowButton } from './desktopCells'
import { signalSx } from './PortalFields'
import { commandLine, type VdiAppRow } from './types'
import { usePaged } from './usePaged'

interface Props {
  apps: VdiAppRow[]
  /** Resolves once answered, and the list says what came of it. */
  onEnable: (app: VdiAppRow, enabled: boolean) => Promise<void>
  onRights: (app: VdiAppRow) => void
  onEdit: (app: VdiAppRow) => void
  onDelete: (app: VdiAppRow) => void
}

/** The folder gives way first: the name of the program says most. */
function ProgramPath({ app }: { app: VdiAppRow }) {
  const end = app.path.lastIndexOf('\\')
  return (
    <Tooltip title={commandLine(app)}>
      <Typography component='div' variant='body2' sx={{ display: 'flex', minWidth: 0, whiteSpace: 'nowrap' }}>
        <Box component='span' sx={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }}>{app.path.slice(0, end)}</Box>
        <Box component='span' sx={{ flexShrink: 0, maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis' }}>{app.path.slice(end)}</Box>
      </Typography>
    </Tooltip>
  )
}

/** Where it can be opened. A server that has not taken the last change yet is no trouble: it soon will. */
function Publication({ app: { enabled, servers } }: { app: VdiAppRow }) {
  const t = useTranslations('vdi')
  const { ready, holding, missing } = servers
  const state = () => {
    if (!enabled) return t('apps.off')
    if (ready === 0) return t('apps.noServer')
    if (holding === ready) return t('apps.published')
    if (holding > 0) return t('apps.publishedOn', { count: holding, total: ready })
    return missing < ready && t('apps.notYet')
  }
  const text = state()

  return (
    <>
      {text && <Typography variant='body2' sx={{ color: enabled && holding > 0 ? 'text.primary' : 'text.secondary' }}>{text}</Typography>}
      {enabled && missing > 0 && <Typography variant='body2' sx={signalSx('warning')}>{t('apps.missing', { count: missing })}</Typography>}
    </>
  )
}

/** The applications of a pool (roadmap#285): where each one is published, and whether anybody may open it. */
export default function AppsTable({ apps, onEnable, onRights, onEdit, onDelete }: Props) {
  const t = useTranslations('vdi')
  const [switching, setSwitching] = useState<string[]>([])
  const { rows, pager } = usePaged(apps, 'vdi-apps-pager')

  const enable = async (app: VdiAppRow, on: boolean) => {
    if (switching.includes(app.id)) return
    setSwitching(ids => [...ids, app.id])
    await onEnable(app, on)
    setSwitching(ids => ids.filter(id => id !== app.id))
  }

  if (apps.length === 0) {
    return <Typography variant='body2' sx={{ py: 4, textAlign: 'center', color: 'text.secondary' }}>{t('apps.empty')}</Typography>
  }

  return (
    <>
      <TableContainer>
        <Table size='small' sx={{ tableLayout: 'fixed', minWidth: 900, '& .MuiTableCell-root': { px: 1 } }}>
          <TableHead>
            <TableRow>
              <TableCell sx={{ width: '22%' }}>{t('pools.name')}</TableCell>
              <TableCell>{t('apps.path')}</TableCell>
              <TableCell sx={{ width: '12%' }}>{t('apps.rights')}</TableCell>
              <TableCell sx={{ width: '22%' }}>{t('apps.publication')}</TableCell>
              <TableCell sx={{ width: 72 }}>{t('apps.active')}</TableCell>
              <TableCell sx={{ width: 112 }} />
            </TableRow>
          </TableHead>
          <TableBody>
            {rows.map(app => {
              const { id, name } = app
              const busy = switching.includes(id)
              return (
                <TableRow key={id} hover data-testid={`vdi-app-${id}`}>
                  <TableCell>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
                      <AppIcon icon={app.icon} />
                      <Typography variant='body2' noWrap title={name}>{name}</Typography>
                    </Box>
                  </TableCell>
                  <TableCell><ProgramPath app={app} /></TableCell>
                  <TableCell><Typography variant='body2' sx={app.entitlements === 0 ? signalSx('warning') : undefined}>{t('apps.rightsCount', { count: app.entitlements })}</Typography></TableCell>
                  <TableCell data-testid={`vdi-app-${id}-publication`}><Publication app={app} /></TableCell>
                  <TableCell>
                    {/* It shows what ProxCenter holds: it only moves once that has changed. Its own role is lost with `slotProps.input`. */}
                    <Switch
                      size='small' checked={app.enabled} onChange={e => void enable(app, e.target.checked)}
                      sx={busy ? { opacity: 0.6 } : undefined}
                      slotProps={{ input: { role: 'switch', 'aria-label': t('apps.activeOf', { name }), 'aria-disabled': busy || undefined } }}
                    />
                  </TableCell>
                  <TableCell align='right' sx={{ whiteSpace: 'nowrap' }}>
                    <RowButton label={t('apps.rights')} name={t('apps.rightsOf', { name })} icon='ri-shield-user-line' onClick={() => onRights(app)} />
                    <RowButton label={t('pools.edit')} name={t('apps.editOf', { name })} icon='ri-edit-line' onClick={() => onEdit(app)} />
                    <RowButton label={t('desktops.delete')} name={t('desktops.deleteTitle', { name })} icon='ri-delete-bin-line' onClick={() => onDelete(app)} />
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </TableContainer>
      {pager}
    </>
  )
}
