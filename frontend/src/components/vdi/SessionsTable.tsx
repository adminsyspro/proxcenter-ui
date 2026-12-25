'use client'

import { useLocale, useTranslations } from 'next-intl'
import { Box, Table, TableBody, TableCell, TableHead, TablePagination, TableRow, Tooltip, Typography } from '@mui/material'
import { useTheme } from '@mui/material/styles'

import { GuestGlyph } from '@/components/ui/glyphs'
import { PAGE_SIZES, STICKY_PAGER_SX } from '@/components/ui/PagedRows'

import { openRowProps, sessionDuration } from './overview/shared'
import { closeReasonText, protocolText, vdiUserLine, type VdiSessionRow } from './types'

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

/** Who was on which desktop, with which protocol, from where, for how long (roadmap#285). Paged by the server. */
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
      <Table size='small' sx={{ tableLayout: 'fixed' }}>
        <TableHead>
          <TableRow>
            <TableCell sx={{ width: '12%' }}>{t('desktops.name')}</TableCell>
            <TableCell sx={{ width: '8%' }}>{t('common.pool')}</TableCell>
            <TableCell sx={{ minWidth: 300 }}>{t('desktops.user')}</TableCell>
            <TableCell sx={{ width: '10%' }}>{t('sessions.portal')}</TableCell>
            <TableCell sx={{ width: '7%' }}>{t('sessions.protocol')}</TableCell>
            <TableCell sx={{ width: '9%' }}>{t('sessions.client')}</TableCell>
            <TableCell sx={{ width: '14%' }}>{t('sessions.started')}</TableCell>
            <TableCell sx={{ width: '10%' }}>{t('sessions.duration')}</TableCell>
          </TableRow>
        </TableHead>
        <TableBody>
          {sessions.map(s => {
            const started = new Date(s.startedAt)
            const seconds = ((s.endedAt ? new Date(s.endedAt) : new Date()).getTime() - started.getTime()) / 1000
            const line = vdiUserLine({ email: s.vdiUserEmail, realmKind: s.vdiUserRealmKind, realmName: s.vdiUserRealm })

            return (
              <TableRow key={s.id} hover data-testid={`vdi-session-${s.id}`} {...openRowProps(onOpen ? () => onOpen(s.id) : undefined)}>
                <TableCell>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
                    <GuestGlyph status={s.endedAt ? undefined : 'running'} dotBorder={theme.palette.background.paper} />
                    <Typography variant='body2' noWrap>{s.desktopName}</Typography>
                  </Box>
                </TableCell>
                <TableCell><Typography variant='body2' noWrap>{s.poolName}</Typography></TableCell>
                <TableCell>
                  <Tooltip title={s.vdiUserName ? `${s.vdiUserName} · ${line}` : line}>
                    <Typography variant='body2' noWrap>{line}</Typography>
                  </Tooltip>
                </TableCell>
                <TableCell><Typography variant='body2' noWrap title={s.portalId ?? undefined}>{s.portalName ?? '-'}</Typography></TableCell>
                <TableCell><Typography variant='body2' noWrap>{protocolText(t as any, s.protocol)}</Typography></TableCell>
                <TableCell><Typography variant='body2' noWrap>{s.clientIp ?? '-'}</Typography></TableCell>
                <TableCell><Typography variant='body2' noWrap>{started.toLocaleString(locale)}</Typography></TableCell>
                <TableCell>
                  {s.endedAt ? (
                    <Box sx={{ display: 'flex', gap: 0.5, minWidth: 0 }}>
                      <Typography variant='body2' noWrap>{sessionDuration(t as any, seconds)}</Typography>
                      {s.closeReason && s.closeReason !== 'closed' && (
                        <Typography variant='body2' noWrap sx={{ color: 'warning.main' }}>{closeReasonText(t as any, s.closeReason)}</Typography>
                      )}
                    </Box>
                  ) : (
                    <Typography variant='body2' noWrap sx={{ color: 'success.main' }}>{t('sessions.open')}</Typography>
                  )}
                </TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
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
