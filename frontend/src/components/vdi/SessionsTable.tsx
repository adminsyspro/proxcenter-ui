'use client'

import { useLocale, useTranslations } from 'next-intl'
import { Box, Table, TableBody, TableCell, TableContainer, TableHead, TablePagination, TableRow, Tooltip, Typography } from '@mui/material'
import { useTheme } from '@mui/material/styles'

import { GuestGlyph } from '@/components/ui/glyphs'
import { PAGE_SIZES, STICKY_PAGER_SX } from '@/components/ui/PagedRows'

import { openRowProps, sessionDuration } from './overview/shared'
import { signalSx } from './PortalFields'
import { closeReasonText, machineOf, protocolText, sessionUser, vdiUserLine, vdiUserTitle, type VdiSessionRow } from './types'

interface Props {
  sessions: VdiSessionRow[]
  total: number
  /** 1-based, as the API counts. */
  page: number
  pageSize: number
  onPage: (page: number) => void
  onPageSize: (size: number) => void
  /** A row was clicked: show the session in the side panel. */
  onOpen?: (sessionId: string) => void
}

/** Who was on which desktop, or which applications they opened on a server, with which protocol, from where, for how long (roadmap#285). Paged by the server. */
export default function SessionsTable({ sessions, total, page, pageSize, onPage, onPageSize, onOpen }: Props) {
  const t = useTranslations('vdi')
  const tc = useTranslations()
  const theme = useTheme()
  const locale = useLocale()

  if (total === 0) {
    return <Typography variant='body2' sx={{ py: 4, textAlign: 'center', color: 'text.secondary' }}>{t('sessions.empty')}</Typography>
  }

  return (
    <>
      {/* Tight cells, and fixed widths for what has a known length: the names share the rest. */}
      <TableContainer>
        <Table size='small' sx={{ tableLayout: 'fixed', minWidth: 980, '& .MuiTableCell-root': { px: 1 } }}>
          <TableHead>
            <TableRow>
              <TableCell sx={{ width: '12%' }}>{t('desktops.name')}</TableCell>
              <TableCell sx={{ width: '8%' }}>{t('common.pool')}</TableCell>
              <TableCell>{t('desktops.user')}</TableCell>
              <TableCell sx={{ width: '7.5%' }}>{t('sessions.portal')}</TableCell>
              <TableCell sx={{ width: 80 }}>{t('sessions.protocol')}</TableCell>
              <TableCell sx={{ width: 124 }}>{t('sessions.client')}</TableCell>
              <TableCell sx={{ width: 156 }}>{t('sessions.started')}</TableCell>
              <TableCell sx={{ width: 150 }}>{t('sessions.duration')}</TableCell>
            </TableRow>
          </TableHead>
          <TableBody>
            {sessions.map(s => {
              const started = new Date(s.startedAt)
              const seconds = ((s.endedAt ? new Date(s.endedAt) : new Date()).getTime() - started.getTime()) / 1000
              const user = sessionUser(s)

              return (
                <TableRow key={s.id} hover data-testid={`vdi-session-${s.id}`} {...openRowProps(onOpen ? () => onOpen(s.id) : undefined)}>
                  <TableCell>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
                      <GuestGlyph status={s.endedAt ? undefined : 'running'} dotBorder={theme.palette.background.paper} />
                      <Typography variant='body2' noWrap title={s.desktopName}>{s.desktopName}</Typography>
                    </Box>
                    {!!s.apps?.length && (
                      <Typography variant='caption' noWrap title={s.apps.join(', ')} data-testid='vdi-session-apps' sx={{ display: 'block', lineHeight: 1.3, color: 'text.secondary' }}>{s.apps.join(', ')}</Typography>
                    )}
                  </TableCell>
                  <TableCell><Typography variant='body2' noWrap title={s.poolName}>{s.poolName}</Typography></TableCell>
                  <TableCell>
                    <Tooltip title={vdiUserTitle(user)}>
                      <Typography variant='body2' noWrap>{vdiUserLine(user)}</Typography>
                    </Tooltip>
                  </TableCell>
                  <TableCell><Typography variant='body2' noWrap title={s.portalId ?? undefined}>{s.portalName ?? '-'}</Typography></TableCell>
                  <TableCell><Typography variant='body2' noWrap>{protocolText(t as any, s.protocol)}</Typography></TableCell>
                  <TableCell><Typography variant='body2' noWrap title={s.clientIp ?? undefined}>{s.clientIp ?? '-'}</Typography></TableCell>
                  <TableCell><Typography variant='body2' noWrap>{started.toLocaleString(locale)}</Typography></TableCell>
                  <TableCell>
                    {s.endedAt ? (
                      <>
                        <Typography variant='body2' sx={{ whiteSpace: 'nowrap' }}>{sessionDuration(t as any, seconds)}</Typography>
                        {/* On its own line, in full: beside the duration, one of the two was cut. */}
                        {s.closeReason && s.closeReason !== 'closed' && (
                          <Typography variant='caption' sx={[{ display: 'block', lineHeight: 1.3, overflowWrap: 'anywhere' }, signalSx('warning')]}>{closeReasonText(t as any, s.closeReason, machineOf({ type: s.poolType }))}</Typography>
                        )}
                      </>
                    ) : (
                      <Typography variant='body2' noWrap sx={{ color: 'success.main' }}>{t('sessions.open')}</Typography>
                    )}
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </TableContainer>
      {(total > PAGE_SIZES[0] || page > 1) && <TablePagination
        component='div'
        count={total}
        page={page - 1}
        onPageChange={(_e, p) => onPage(p + 1)}
        rowsPerPage={pageSize}
        onRowsPerPageChange={e => onPageSize(Number(e.target.value))}
        rowsPerPageOptions={PAGE_SIZES}
        labelRowsPerPage={tc('common.rowsPerPage')}
        sx={STICKY_PAGER_SX}
      />}
    </>
  )
}
