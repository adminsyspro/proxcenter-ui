'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import {
  Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, MenuItem, Table, TableBody, TableCell, TableHead, TableRow,
  TextField, Tooltip, Typography,
} from '@mui/material'
import { useTheme } from '@mui/material/styles'

import { MetricBar, StatusChip } from '@/components/VmsTable'
import { GuestGlyph, NodeGlyph } from '@/components/ui/glyphs'
import { formatBytes } from '@/utils/format'

import { SMALL_SELECT_SX, vdiErrorText, vdiUserLabel, vdiUserLine, type VdiDesktopRow, type VdiOptions } from './types'
import { usePaged } from './usePaged'

const STATE_ICONS: Record<string, string> = {
  provisioning: 'ri-loader-4-line',
  ready: 'ri-checkbox-circle-line',
  assigned: 'ri-user-line',
  in_use: 'ri-play-circle-line',
  deleting: 'ri-delete-bin-line',
  error: 'ri-error-warning-line',
}

/** A gauge of a running desktop, a dash when the figure is unknown or the desktop is off. */
function gauge(d: VdiDesktopRow, testId: string, percent: number | null, title?: string) {
  const body = d.power === 'running' && percent !== null && Number.isFinite(percent)
    ? <MetricBar value={percent} />
    : <Typography variant='body2' noWrap>-</Typography>

  return (
    <Box data-testid={testId} title={d.power === 'running' && percent !== null ? title : undefined}>{body}</Box>
  )
}

export type DesktopAction = 'assign' | 'unassign' | 'retry' | 'delete'

interface Props {
  desktops: VdiDesktopRow[]
  vdiUsers: VdiOptions['vdiUsers']
  onAction: (desktop: VdiDesktopRow, action: DesktopAction, vdiUserId?: string) => void
}

/** The desktops of a pool (roadmap#285), one line each, with the actions their state allows. */
export default function DesktopsTable({ desktops, vdiUsers, onAction }: Props) {
  const t = useTranslations('vdi')
  const theme = useTheme()
  const dark = theme.palette.mode === 'dark'
  const dot = theme.palette.background.paper
  const [assign, setAssign] = useState<VdiDesktopRow | null>(null)
  const [assignee, setAssignee] = useState('')
  const [remove, setRemove] = useState<VdiDesktopRow | null>(null)
  const [free, setFree] = useState<VdiDesktopRow | null>(null)
  const { rows, pager } = usePaged(desktops, 'vdi-desktops-pager')
  // Only a pool that offers SSH has keys to speak of.
  const withHostKeys = desktops.some(d => d.sshHostKeySource)

  if (desktops.length === 0) {
    return <Typography variant='body2' sx={{ py: 4, textAlign: 'center', color: 'text.secondary' }}>{t('desktops.empty')}</Typography>
  }

  const action = (key: string, icon: string, onClick: () => void) => (
    <Tooltip title={t(`desktops.${key}`)}>
      <IconButton size='small' aria-label={t(`desktops.${key}`)} onClick={onClick}><i className={icon} /></IconButton>
    </Tooltip>
  )

  // It may wait long for its first boot: the admin can already give it up.
  const waitsForBoot = (d: VdiDesktopRow) => d.state === 'provisioning' && d.hostKeyStep === 'boot'

  const stateText = (d: VdiDesktopRow) => {
    if (d.state === 'error' && d.error) return vdiErrorText(t as any, d.error)
    if (d.state === 'provisioning' && d.hostKeyStep) return t('desktops.hostKeyReading')

    return t(`desktops.states.${d.state}`)
  }

  const hostKeyText = (source: string | null | undefined) => {
    if (source === 'provisioning' || source === 'first_use') return t(`desktops.hostKeySources.${source}`)

    return '-'
  }

  return (
    <>
      <Table size='small' sx={{ tableLayout: 'fixed' }}>
        <TableHead>
          <TableRow>
            <TableCell sx={{ width: '14%' }}>{t('desktops.name')}</TableCell>
            <TableCell sx={{ width: '7%' }}>{t('desktops.node')}</TableCell>
            <TableCell sx={{ width: '8%' }}>{t('desktops.power')}</TableCell>
            <TableCell sx={{ width: '11%' }}>{t('desktops.state')}</TableCell>
            {withHostKeys && <TableCell sx={{ width: '10%' }}>{t('desktops.hostKey')}</TableCell>}
            <TableCell sx={{ width: '7%' }}>{t('desktops.cpu')}</TableCell>
            <TableCell sx={{ width: '7%' }}>{t('desktops.ram')}</TableCell>
            <TableCell sx={{ minWidth: 300 }}>{t('desktops.user')}</TableCell>
            <TableCell sx={{ width: '8%' }}>{t('sessions.portal')}</TableCell>
            <TableCell sx={{ width: 96 }} />
          </TableRow>
        </TableHead>
        <TableBody>
          {rows.map(d => (
            <TableRow key={d.id} hover data-testid={`vdi-desktop-${d.id}`}>
              <TableCell>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
                  <GuestGlyph status={d.power} dotBorder={dot} />
                  <Typography variant='body2' noWrap>{d.name}</Typography>
                  <Typography variant='body2' noWrap sx={{ color: 'text.secondary' }}>{`#${d.vmid}`}</Typography>
                </Box>
              </TableCell>
              <TableCell>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
                  <NodeGlyph status={d.power === 'unknown' ? undefined : 'online'} dark={dark} dotBorder={dot} />
                  <Typography variant='body2' noWrap>{d.node}</Typography>
                </Box>
              </TableCell>
              <TableCell><StatusChip status={d.power} /></TableCell>
              <TableCell data-testid={`vdi-desktop-${d.id}-state`}>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, color: d.state === 'error' ? 'error.main' : 'text.primary' }}>
                  <i className={STATE_ICONS[d.state] ?? 'ri-question-line'} style={{ fontSize: 16, flexShrink: 0 }} />
                  <Tooltip title={stateText(d)}>
                    <Typography variant='body2' noWrap sx={{ color: 'inherit' }}>{stateText(d)}</Typography>
                  </Tooltip>
                </Box>
              </TableCell>
              {withHostKeys && (
                <TableCell data-testid={`vdi-desktop-${d.id}-host-key`}>
                  <Tooltip title={hostKeyText(d.sshHostKeySource)}>
                    <Typography variant='body2' noWrap>{hostKeyText(d.sshHostKeySource)}</Typography>
                  </Tooltip>
                </TableCell>
              )}
              <TableCell>{gauge(d, `vdi-desktop-${d.id}-cpu`, d.cpu == null ? null : d.cpu * 100)}</TableCell>
              <TableCell>
                {gauge(d, `vdi-desktop-${d.id}-ram`, d.mem != null && d.maxmem ? d.mem / d.maxmem * 100 : null, d.mem != null && d.maxmem ? `${formatBytes(d.mem, 1)} / ${formatBytes(d.maxmem, 1)}` : undefined)}
              </TableCell>
              <TableCell>
                {d.assignedVdiUser ? (() => {
                  const u = d.assignedVdiUser
                  const line = vdiUserLine(u)

                  return (
                    <Tooltip title={u.name ? `${u.name} · ${line}` : line}>
                      <Typography variant='body2' noWrap>{line}</Typography>
                    </Tooltip>
                  )
                })()
                : <Typography variant='body2' noWrap>-</Typography>}
              </TableCell>
              <TableCell><Typography variant='body2' noWrap>{d.portalName ?? '-'}</Typography></TableCell>
              <TableCell align='right' sx={{ whiteSpace: 'nowrap' }}>
                {d.state === 'ready' && action('assign', 'ri-user-add-line', () => { setAssignee(vdiUsers[0]?.id ?? ''); setAssign(d) })}
                {d.state === 'assigned' && action('unassign', 'ri-user-unfollow-line', () => setFree(d))}
                {(d.state === 'error' || waitsForBoot(d)) && action('retry', 'ri-refresh-line', () => onAction(d, 'retry'))}
                {((d.state !== 'provisioning' && d.state !== 'deleting') || waitsForBoot(d)) && action('delete', 'ri-delete-bin-line', () => setRemove(d))}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {pager}

      <Dialog open={!!assign} onClose={() => setAssign(null)} maxWidth='xs' fullWidth>
        <DialogTitle>{assign ? t('desktops.assignTitle', { name: assign.name }) : ''}</DialogTitle>
        <DialogContent sx={{ pt: '20px !important' }}>
          <TextField select size='small' fullWidth sx={SMALL_SELECT_SX} label={t('desktops.user')} value={assignee} onChange={e => setAssignee(e.target.value)}>
            {vdiUsers.map(u => <MenuItem key={u.id} value={u.id}>{vdiUserLabel(u)}</MenuItem>)}
          </TextField>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setAssign(null)}>{t('common.cancel')}</Button>
          <Button
            variant='contained'
            disabled={!assignee}
            onClick={() => {
              if (assign) onAction(assign, 'assign', assignee)
              setAssign(null)
            }}
          >
            {t('desktops.assign')}
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={!!free} onClose={() => setFree(null)} maxWidth='xs' fullWidth>
        <DialogTitle>{free ? t('desktops.unassignTitle', { name: free.name }) : ''}</DialogTitle>
        <DialogContent sx={{ pt: '20px !important' }}>
          <Typography variant='body2'>{t('desktops.unassignConfirm')}</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setFree(null)}>{t('common.cancel')}</Button>
          <Button
            color='error'
            variant='contained'
            onClick={() => {
              if (free) onAction(free, 'unassign')
              setFree(null)
            }}
          >
            {t('desktops.unassign')}
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={!!remove} onClose={() => setRemove(null)} maxWidth='xs' fullWidth>
        <DialogTitle>{remove ? t('desktops.deleteTitle', { name: remove.name }) : ''}</DialogTitle>
        <DialogContent sx={{ pt: '20px !important' }}>
          <Typography variant='body2'>{t('desktops.deleteConfirm')}</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRemove(null)}>{t('common.cancel')}</Button>
          <Button
            color='error'
            variant='contained'
            onClick={() => {
              if (remove) onAction(remove, 'delete')
              setRemove(null)
            }}
          >
            {t('desktops.delete')}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  )
}
