'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import {
  Button, Dialog, DialogActions, DialogContent, DialogTitle, Menu, MenuItem, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, TextField, Tooltip, Typography,
} from '@mui/material'

import CertificateDialog from './CertificateDialog'
import { leaving, LoadCells, MachineCells, Remedies, RowButton, StateCell, waitsForBoot } from './desktopCells'
import ForgetDialog from './ForgetDialog'
import { CellNotes, MAIN_SX, OneLine, ROWS_SX } from './OneLine'
import { SMALL_SELECT_SX, vdiUserLabel, vdiUserLine, vdiUserTitle, type VdiDesktopRow, type VdiOptions } from './types'
import { usePaged } from './usePaged'

export type DesktopAction = 'assign' | 'unassign' | 'retry' | 'delete' | 'forget'

/** A name Windows takes; the server never prepares a desktop with another one. */
const WINDOWS_NAME = /^(?!\d+$)[a-z0-9]([a-z0-9-]{0,13}[a-z0-9])?$/i

/**
 * Never prepared for RDP from now on: somebody has had it, or Windows refuses
 * its name. A free desktop never used is only waiting for its turn.
 */
function mustBeRecreated(d: VdiDesktopRow): boolean {
  if (d.rdpReady !== false) return false
  if (d.state === 'assigned' || d.state === 'in_use') return true
  return d.state === 'ready' && (!!d.lastSessionEndAt || !WINDOWS_NAME.test(d.name))
}

interface Props {
  desktops: VdiDesktopRow[]
  vdiUsers: VdiOptions['vdiUsers']
  onAction: (desktop: VdiDesktopRow, action: DesktopAction, vdiUserId?: string) => void
  /** The pool offers RDP. */
  rdp?: boolean
  /** A new certificate was accepted. */
  onChanged?: () => void
}

/** The desktops of a pool (roadmap#285), one line each, with the actions their state allows. */
export default function DesktopsTable({ desktops, vdiUsers, onAction, rdp, onChanged }: Props) {
  const t = useTranslations('vdi')
  const [assign, setAssign] = useState<VdiDesktopRow | null>(null)
  const [assignee, setAssignee] = useState('')
  const [remove, setRemove] = useState<VdiDesktopRow | null>(null)
  const [free, setFree] = useState<VdiDesktopRow | null>(null)
  const [menu, setMenu] = useState<{ anchor: HTMLElement; desktop: VdiDesktopRow } | null>(null)
  const [forget, setForget] = useState<VdiDesktopRow | null>(null)
  const [certificate, setCertificate] = useState<VdiDesktopRow | null>(null)
  const { rows, pager } = usePaged(desktops, 'vdi-desktops-pager')

  if (desktops.length === 0) {
    return <Typography variant='body2' sx={{ py: 4, textAlign: 'center', color: 'text.secondary' }}>{t('desktops.empty')}</Typography>
  }

  const action = (key: string, icon: string, onClick: (e: React.MouseEvent<HTMLElement>) => void, menuButton?: boolean) =>
    <RowButton label={t(`desktops.${key}`)} icon={icon} onClick={onClick} menu={menuButton} />

  const warningsOf = (d: VdiDesktopRow) => [
    ...(rdp && mustBeRecreated(d) ? [{ text: t('desktops.recreateForRdp') }] : []),
    ...(d.sourcesError ? [{ text: t(`desktops.sourcesErrors.${d.sourcesError.code}`, { address: d.sourcesError.address ?? '' }) }] : []),
    ...(d.ruleError ? [{ text: t(`desktops.ruleErrors.${d.ruleError}`) }] : []),
  ]

  return (
    <>
      {/* Tight cells: at 1440 px with the menu open, only a very long name is cut. */}
      <TableContainer>
        <Table size='small' sx={{ ...ROWS_SX, minWidth: 1060, '& .MuiTableCell-root': { px: 1 } }}>
          <TableHead>
            <TableRow>
              <TableCell sx={{ width: '13.5%' }}>{t('desktops.name')}</TableCell>
              <TableCell sx={{ width: '6.5%' }}>{t('desktops.node')}</TableCell>
              <TableCell sx={{ width: 90 }}>{t('desktops.power')}</TableCell>
              <TableCell sx={{ width: '17%' }}>{t('desktops.state')}</TableCell>
              <TableCell sx={{ width: '5.5%' }}>{t('desktops.cpu')}</TableCell>
              <TableCell sx={{ width: '5.5%' }}>{t('desktops.ram')}</TableCell>
              <TableCell>{t('desktops.user')}</TableCell>
              <TableCell sx={{ width: '6.5%' }}>{t('sessions.portal')}</TableCell>
              <TableCell sx={{ width: 108 }} />
            </TableRow>
          </TableHead>
          <TableBody>
            {rows.map(d => (
              <TableRow key={d.id} hover data-testid={`vdi-desktop-${d.id}`}>
                <MachineCells desktop={d} />
                <StateCell desktop={d} kind='desktop' warnings={warningsOf(d)} />
                <LoadCells desktop={d} />
                <TableCell>
                  <OneLine>
                    {d.assignedVdiUser ? (() => {
                      const u = { ...d.assignedVdiUser, displayName: d.assignedVdiUser.name }

                      return (
                        <Tooltip title={vdiUserTitle(u)}>
                          <Typography variant='body2' noWrap sx={MAIN_SX}>{vdiUserLine(u)}</Typography>
                        </Tooltip>
                      )
                    })()
                    : <Typography variant='body2' noWrap>-</Typography>}
                    <CellNotes notes={d.domainAccount ? [{ text: t('desktops.domainAccount', { account: d.domainAccount }) }] : []} />
                  </OneLine>
                </TableCell>
                <TableCell><Typography variant='body2' noWrap>{d.portalName ?? '-'}</Typography></TableCell>
                <TableCell align='right' sx={{ whiteSpace: 'nowrap' }}>
                  {rdp && d.rdpReady && d.state === 'ready' && action('assign', 'ri-user-add-line', () => { setAssignee(vdiUsers[0]?.id ?? ''); setAssign(d) })}
                  {d.state === 'assigned' && action('unassign', 'ri-user-unfollow-line', () => setFree(d))}
                  {(d.state === 'error' || waitsForBoot(d)) && action('retry', 'ri-refresh-line', () => onAction(d, 'retry'))}
                  {(d.state !== 'provisioning' || waitsForBoot(d)) && d.state !== 'deleting' && action('delete', 'ri-delete-bin-line', () => setRemove(d))}
                  {leaving(d) && <RowButton label={t('forget.action', { count: 1 })} icon='ri-link-unlink-m' onClick={() => setForget(d)} />}
                  {rdp && d.rdpReady && d.state !== 'deleting' && action('more', 'ri-more-2-fill', e => setMenu({ anchor: e.currentTarget, desktop: d }), true)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableContainer>
      {pager}
      <Remedies desktops={desktops} kind='desktop' />

      <Menu anchorEl={menu?.anchor ?? null} open={!!menu} onClose={() => setMenu(null)}>
        <MenuItem onClick={() => { setCertificate(menu!.desktop); setMenu(null) }}>
          <i className='ri-shield-keyhole-line' style={{ marginRight: 8 }} />{t('desktops.acceptCertificate')}
        </MenuItem>
      </Menu>
      <CertificateDialog desktop={certificate} onClose={() => setCertificate(null)} onAccepted={onChanged} />

      <ForgetDialog computers={forget ? [forget] : []} onClose={() => setForget(null)} onForget={() => onAction(forget!, 'forget')} />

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
