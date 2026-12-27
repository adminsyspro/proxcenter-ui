'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import {
  Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, Menu, MenuItem, Table, TableBody, TableCell, TableContainer, TableHead, TableRow,
  TextField, Tooltip, Typography,
} from '@mui/material'
import { useTheme } from '@mui/material/styles'

import { MetricBar, StatusChip } from '@/components/VmsTable'
import { GuestGlyph, NodeGlyph } from '@/components/ui/glyphs'
import { formatBytes } from '@/utils/format'

import CertificateDialog from './CertificateDialog'
import ForgetDialog from './ForgetDialog'
import { ErrorText, signalSx } from './PortalFields'
import { PREP_ERRORS, SMALL_SELECT_SX, TEMPLATE_ERRORS, vdiErrorText, vdiUserLabel, vdiUserLine, type VdiDesktopRow, type VdiOptions } from './types'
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

export type DesktopAction = 'assign' | 'unassign' | 'retry' | 'delete' | 'forget'

/** Of a desktop being deleted: its computer cannot be removed from the domain yet. */
const LEAVE_ERRORS = ['ad_unreachable', 'ad_refused']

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

const waitsForBoot = (d: VdiDesktopRow) => d.state === 'provisioning' && d.prepStep === 'boot'

/** The desktops of a pool (roadmap#285), one line each, with the actions their state allows. */
export default function DesktopsTable({ desktops, vdiUsers, onAction, rdp, onChanged }: Props) {
  const t = useTranslations('vdi')
  const theme = useTheme()
  const dark = theme.palette.mode === 'dark'
  const dot = theme.palette.background.paper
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

  const button = (label: string, icon: string, onClick: (e: React.MouseEvent<HTMLElement>) => void, menuButton?: boolean) => (
    <Tooltip title={label}>
      <IconButton size='small' aria-label={label} aria-haspopup={menuButton ? 'menu' : undefined} onClick={onClick}><i className={icon} /></IconButton>
    </Tooltip>
  )
  const action = (key: string, ...rest: [icon: string, onClick: (e: React.MouseEvent<HTMLElement>) => void, menuButton?: boolean]) => button(t(`desktops.${key}`), ...rest)

  const stateText = (d: VdiDesktopRow) => {
    if (d.state === 'error' && d.error) return vdiErrorText(t as any, d.error)

    return t(`desktops.states.${d.state}`)
  }
  // The cause and its remedy, then what to do with the desktop itself: rebuilding a
  // clone of a bad template would only make the same desktop again.
  const hint = (code: string) => [
    t(`remedies.${code}`),
    PREP_ERRORS.includes(code) && !TEMPLATE_ERRORS.includes(code) && t('desktops.thenRebuild'),
  ].filter(Boolean).join(' ')
  /** A desktop whose VM is gone stays listed until its computer has left the domain: its state does not say why. */
  const leaving = (d: VdiDesktopRow) => (d.state === 'deleting' && LEAVE_ERRORS.includes(d.error ?? '') ? d.error : null)
  const failure = (d: VdiDesktopRow) => (d.state === 'error' ? d.error : leaving(d))
  const stateTitle = (d: VdiDesktopRow) => {
    const code = failure(d)

    return code && t.has(`remedies.${code}`) ? `${vdiErrorText(t as any, code)}. ${hint(code)}` : stateText(d)
  }
  // Said once per error under the table: a cell is too narrow for what to do.
  const remedies = [...new Set(desktops.flatMap(d => failure(d) ?? []))].filter(code => t.has(`remedies.${code}`))
  const prepText = (d: VdiDesktopRow) =>
    d.state === 'provisioning' && d.prepStep && t.has(`desktops.prepSteps.${d.prepStep}`) ? t(`desktops.prepSteps.${d.prepStep}`) : null

  return (
    <>
      {/* Tight cells: at 1440 px with the menu open, only a very long name is cut. */}
      <TableContainer>
        <Table size='small' sx={{ tableLayout: 'fixed', minWidth: 960, '& .MuiTableCell-root': { px: 1 } }}>
          <TableHead>
            <TableRow>
              <TableCell sx={{ width: '13.5%' }}>{t('desktops.name')}</TableCell>
              <TableCell sx={{ width: '6.5%' }}>{t('desktops.node')}</TableCell>
              <TableCell sx={{ width: 90 }}>{t('desktops.power')}</TableCell>
              <TableCell sx={{ width: '15%' }}>{t('desktops.state')}</TableCell>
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
                    <Tooltip title={stateTitle(d)}>
                      {/* Read in full: why it failed can be long, and so can a state in French. */}
                      <Typography variant='body2' sx={{ color: 'inherit', minWidth: 0, overflowWrap: 'anywhere' }}>
                        {d.state === 'error' && d.error ? <ErrorText code={d.error} /> : stateText(d)}
                      </Typography>
                    </Tooltip>
                  </Box>
                  {leaving(d) && <Typography variant='caption' sx={[{ display: 'block', lineHeight: 1.3 }, signalSx('warning')]}>{vdiErrorText(t as any, leaving(d))}</Typography>}
                  {prepText(d) && <Typography variant='caption' sx={{ display: 'block', color: 'text.secondary', lineHeight: 1.3 }}>{prepText(d)}</Typography>}
                  {rdp && mustBeRecreated(d) && <Typography variant='caption' sx={[{ display: 'block', lineHeight: 1.3 }, signalSx('warning')]}>{t('desktops.recreateForRdp')}</Typography>}
                </TableCell>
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
                  {d.domainAccount && (
                    <Tooltip title={d.domainAccount}>
                      <Typography variant='caption' noWrap sx={{ display: 'block', color: 'text.secondary' }}>{t('desktops.domainAccount', { account: d.domainAccount })}</Typography>
                    </Tooltip>
                  )}
                </TableCell>
                <TableCell><Typography variant='body2' noWrap>{d.portalName ?? '-'}</Typography></TableCell>
                <TableCell align='right' sx={{ whiteSpace: 'nowrap' }}>
                  {rdp && d.rdpReady && d.state === 'ready' && action('assign', 'ri-user-add-line', () => { setAssignee(vdiUsers[0]?.id ?? ''); setAssign(d) })}
                  {d.state === 'assigned' && action('unassign', 'ri-user-unfollow-line', () => setFree(d))}
                  {(d.state === 'error' || waitsForBoot(d)) && action('retry', 'ri-refresh-line', () => onAction(d, 'retry'))}
                  {(d.state !== 'provisioning' || waitsForBoot(d)) && d.state !== 'deleting' && action('delete', 'ri-delete-bin-line', () => setRemove(d))}
                  {leaving(d) && button(t('forget.action', { count: 1 }), 'ri-link-unlink-m', () => setForget(d))}
                  {rdp && d.rdpReady && d.state !== 'deleting' && action('more', 'ri-more-2-fill', e => setMenu({ anchor: e.currentTarget, desktop: d }), true)}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableContainer>
      {pager}
      {remedies.map(code => (
        <Alert key={code} severity='warning' sx={{ mt: 1.5 }} data-testid={`vdi-remedy-${code}`}>
          <Typography variant='body2' sx={{ fontWeight: 600 }}>{vdiErrorText(t as any, code)}</Typography>
          <Typography variant='body2'>{hint(code)}</Typography>
        </Alert>
      ))}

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
