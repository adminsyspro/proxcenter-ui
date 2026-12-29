'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import { Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Tooltip, Typography } from '@mui/material'

import { APPS_LIMITS } from '@/lib/vdi/appsPool'

import { leaving, LoadCells, MachineCells, Remedies, RowButton, StateCell, waitsForBoot } from './desktopCells'
import ForgetDialog from './ForgetDialog'
import { signalSx } from './PortalFields'
import ServerRemovalDialog from './ServerRemovalDialog'
import ServerSessionsDialog from './ServerSessionsDialog'
import { formatDuration, isOff, silentFor, vdiRemedyText, type VdiDesktopRow, type VdiPoolRow, type VdiServerSession } from './types'
import { usePaged } from './usePaged'

interface Props {
  pool: Pick<VdiPoolRow, 'sessionsPerServer' | 'licenseServer'>
  servers: VdiDesktopRow[]
  /** Resolves once answered and the list read again. */
  onMaintenance: (server: VdiDesktopRow, on: boolean) => Promise<void>
  onRemove: React.ComponentProps<typeof ServerRemovalDialog>['onRemove']
  onCloseSession: (server: VdiDesktopRow, session: VdiServerSession) => Promise<string | null>
  /** Gives up on the computer of a server whose VM is gone, that cannot leave the domain. */
  onForget: (server: VdiDesktopRow) => void
}

type DialogKind = 'people' | 'retry' | 'delete' | 'forget'

const NOTE_SX = { display: 'block', lineHeight: 1.3, overflowWrap: 'anywhere' } as const

/** What deserves attention on a server, under its state. Only a ready one is looked at. */
function ServerNotes({ server: d, licensed }: { server: VdiDesktopRow; licensed: boolean }) {
  const t = useTranslations('vdi')
  if (d.state !== 'ready' || !d.server) return null
  const { info } = d.server
  const silent = silentFor(d)
  const trial = licensed ? null : info?.trialDays ?? null
  const setting = (name: string) => (t.has(`servers.settings.${name}` as any) ? t(`servers.settings.${name}` as any) : name)

  const warnings = [
    info?.roleInService === false && t('servers.roleGone'),
    trial !== null && trial <= APPS_LIMITS.trialWarningDays && t('servers.trial', { count: trial }),
    info && info.overridden.length > 0 && t('servers.overridden', { names: info.overridden.map(setting).join(', ') }),
  ].filter((text): text is string => !!text)
  /** One that says more under the pointer, and to the keyboard. */
  const explained = (text: string, help: string | null) => (
    <Tooltip title={help} describeChild>
      <Typography variant='caption' tabIndex={0} sx={[NOTE_SX, signalSx('warning')]}>{text}</Typography>
    </Tooltip>
  )

  return (
    <>
      {silent !== null && explained(t('servers.silentSince', { ago: formatDuration(silent) }), vdiRemedyText(t as any, 'server_silent', 'server'))}
      {warnings.map(text => <Typography key={text} variant='caption' sx={[NOTE_SX, signalSx('warning')]}>{text}</Typography>)}
      {info?.welcomeMessage && explained(t('servers.welcomeMessage'), t('servers.welcomeMessageHelp'))}
    </>
  )
}

/** The servers of a pool of applications (roadmap#285): several people share each one, so none is ever given to a user. */
export default function ServersTable({ pool, servers, onMaintenance, onRemove, onCloseSession, onForget }: Props) {
  const t = useTranslations('vdi')
  // The last dialog opened. Its server is kept once closed: it is the key of what the dialog holds.
  const [dialog, setDialog] = useState<{ kind: DialogKind; id: string; open: boolean }>({ kind: 'people', id: '', open: false })
  const [switching, setSwitching] = useState<string[]>([])
  const { rows, pager } = usePaged(servers, 'vdi-servers-pager')

  // Taken from the list, that is read again under the dialog.
  const chosen = dialog.open ? servers.find(d => d.id === dialog.id && (dialog.kind !== 'people' || d.state === 'ready')) ?? null : null
  const inDialog = (...kinds: DialogKind[]) => (kinds.includes(dialog.kind) ? chosen : null)
  const forgotten = inDialog('forget')
  // This one only: a late answer about a server that is gone does not close the dialog of another.
  const close = () => setDialog(d => (d.kind === dialog.kind && d.id === dialog.id ? { ...d, open: false } : d))
  // Gone, or nobody can be on it any more: the dialog closes, and does not come back by itself.
  if (dialog.open && !chosen) close()

  const switchMaintenance = async (d: VdiDesktopRow, on: boolean) => {
    setSwitching(ids => [...ids, d.id])
    try {
      await onMaintenance(d, on)
    } finally {
      setSwitching(ids => ids.filter(id => id !== d.id))
    }
  }

  if (servers.length === 0) {
    return <Typography variant='body2' sx={{ py: 4, textAlign: 'center', color: 'text.secondary' }}>{t('servers.empty')}</Typography>
  }

  const actions = (d: VdiDesktopRow) => {
    const ready = d.state === 'ready'
    const maintenance = !!d.server?.maintenance
    const blocked = ready && !maintenance && t('servers.maintenanceFirst')
    const { name, id } = d
    const open = (kind: DialogKind) => () => setDialog({ kind, id, open: true })
    const busy = switching.includes(id)
    return (
      <>
        {ready && <RowButton label={t('servers.people')} name={t('servers.peopleOf', { name })} icon='ri-group-line' onClick={open('people')} />}
        {ready && (maintenance
          ? <RowButton label={t('servers.maintenanceOff')} name={t('servers.maintenanceOffOf', { name })} icon='ri-play-circle-line' busy={busy} onClick={() => void switchMaintenance(d, false)} />
          : <RowButton label={t('servers.maintenanceOn')} name={t('servers.maintenanceOnOf', { name })} icon='ri-tools-line' busy={busy} onClick={() => void switchMaintenance(d, true)} />)}
        {(ready || d.state === 'error' || waitsForBoot(d)) && (
          <>
            <RowButton label={t('servers.recreate')} name={t('servers.recreateOf', { name })} icon='ri-refresh-line' blocked={blocked} onClick={open('retry')} />
            <RowButton label={t('desktops.delete')} name={t('desktops.deleteTitle', { name })} icon='ri-delete-bin-line' blocked={blocked} onClick={open('delete')} />
          </>
        )}
        {leaving(d) && <RowButton label={t('forget.action', { count: 1 })} name={t('forget.title', { count: 1, name })} icon='ri-link-unlink-m' onClick={open('forget')} />}
      </>
    )
  }

  return (
    <>
      <TableContainer>
        <Table size='small' sx={{ tableLayout: 'fixed', minWidth: 900, '& .MuiTableCell-root': { px: 1 } }}>
          <TableHead>
            <TableRow>
              <TableCell sx={{ width: '18%' }}>{t('servers.name')}</TableCell>
              <TableCell sx={{ width: '10%' }}>{t('desktops.node')}</TableCell>
              <TableCell sx={{ width: 90 }}>{t('desktops.power')}</TableCell>
              <TableCell>{t('desktops.state')}</TableCell>
              <TableCell sx={{ width: '8%' }}>{t('desktops.cpu')}</TableCell>
              <TableCell sx={{ width: '8%' }}>{t('desktops.ram')}</TableCell>
              <TableCell sx={{ width: 90 }}>{t('servers.sessions')}</TableCell>
              <TableCell sx={{ width: 144 }} />
            </TableRow>
          </TableHead>
          <TableBody>
            {rows.map(d => (
              <TableRow key={d.id} hover data-testid={`vdi-desktop-${d.id}`}>
                <MachineCells desktop={d} />
                <StateCell desktop={d} kind='server'><ServerNotes server={d} licensed={!!pool.licenseServer} /></StateCell>
                <LoadCells desktop={d} />
                <TableCell data-testid={`vdi-server-${d.id}-sessions`}>
                  <Typography variant='body2' noWrap>
                    {d.server?.info && !isOff(d) ? t('servers.sessionsOf', { count: d.server.info.sessions.length, max: pool.sessionsPerServer ?? APPS_LIMITS.defaultSessions }) : '-'}
                  </Typography>
                </TableCell>
                <TableCell align='right' sx={{ whiteSpace: 'nowrap' }}>{actions(d)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableContainer>
      {pager}
      <Remedies desktops={servers} kind='server' />

      <ServerSessionsDialog key={`people-${dialog.id}`} server={inDialog('people')} onClose={close} onCloseSession={onCloseSession} />
      <ServerRemovalDialog
        key={`removal-${dialog.kind}-${dialog.id}`} server={inDialog('retry', 'delete')} action={dialog.kind === 'retry' ? 'retry' : 'delete'} onClose={close} onRemove={onRemove}
      />
      <ForgetDialog computers={forgotten ? [forgotten] : []} onClose={close} onForget={() => onForget(forgotten!)} />
    </>
  )
}
