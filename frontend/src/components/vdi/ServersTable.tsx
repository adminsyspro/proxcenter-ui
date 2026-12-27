'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import { Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Tooltip, Typography } from '@mui/material'

import { APPS_LIMITS } from '@/lib/vdi/appsPool'

import { leaving, LoadCells, MachineCells, Remedies, RowButton, StateCell, waitsForBoot } from './desktopCells'
import ForgetDialog from './ForgetDialog'
import { signalSx } from './PortalFields'
import ServerRemovalDialog, { type ServerRemoval } from './ServerRemovalDialog'
import ServerSessionsDialog from './ServerSessionsDialog'
import { formatDuration, silentFor, type VdiDesktopRow, type VdiPoolRow, type VdiServerSession } from './types'
import { usePaged } from './usePaged'

interface Props {
  pool: Pick<VdiPoolRow, 'sessionsPerServer' | 'licenseServer'>
  servers: VdiDesktopRow[]
  onMaintenance: (server: VdiDesktopRow, on: boolean) => void
  onRemove: React.ComponentProps<typeof ServerRemovalDialog>['onRemove']
  onCloseSession: (server: VdiDesktopRow, session: VdiServerSession) => Promise<string | null>
  /** Gives up on the computer of a server whose VM is gone, that cannot leave the domain. */
  onForget: (server: VdiDesktopRow) => void
}

const NOTE_SX = { display: 'block', lineHeight: 1.3, overflowWrap: 'anywhere' } as const

/** What deserves attention on a server, under its state. Only a ready one is looked at. */
function ServerNotes({ server: d, licensed }: { server: VdiDesktopRow; licensed: boolean }) {
  const t = useTranslations('vdi')
  if (d.state !== 'ready' || !d.server) return null
  const { maintenance, info } = d.server
  const silent = silentFor(d)
  const trial = licensed ? null : info?.trialDays ?? null
  const setting = (name: string) => (t.has(`servers.settings.${name}` as any) ? t(`servers.settings.${name}` as any) : name)

  const warnings = [
    silent !== null && t('servers.silentSince', { ago: formatDuration(silent) }),
    info?.roleInService === false && t('servers.roleGone'),
    trial !== null && trial <= APPS_LIMITS.trialWarningDays && t('servers.trial', { count: trial }),
    info && info.overridden.length > 0 && t('servers.overridden', { names: info.overridden.map(setting).join(', ') }),
  ].filter((text): text is string => !!text)

  return (
    <>
      {maintenance && <Typography variant='caption' sx={{ ...NOTE_SX, color: 'text.secondary' }}>{t('servers.inMaintenance')}</Typography>}
      {warnings.map(text => <Typography key={text} variant='caption' sx={[NOTE_SX, signalSx('warning')]}>{text}</Typography>)}
      {info?.welcomeMessage && (
        <Tooltip title={t('servers.welcomeMessageHelp')} describeChild>
          <Typography variant='caption' tabIndex={0} sx={[NOTE_SX, signalSx('warning')]}>{t('servers.welcomeMessage')}</Typography>
        </Tooltip>
      )}
    </>
  )
}

/** The servers of a pool of applications (roadmap#285): several people share each one, so none is ever given to a user. */
export default function ServersTable({ pool, servers, onMaintenance, onRemove, onCloseSession, onForget }: Props) {
  const t = useTranslations('vdi')
  const [removal, setRemoval] = useState<ServerRemoval | null>(null)
  const [forget, setForget] = useState<VdiDesktopRow | null>(null)
  const [peopleOf, setPeopleOf] = useState<string | null>(null)
  const { rows, pager } = usePaged(servers, 'vdi-servers-pager')

  // Taken from the list, that is read again under the dialog.
  const people = servers.find(d => d.id === peopleOf && d.state === 'ready') ?? null
  // Gone, or no longer ready: the dialog closes, and does not come back by itself.
  if (peopleOf && !people) setPeopleOf(null)

  if (servers.length === 0) {
    return <Typography variant='body2' sx={{ py: 4, textAlign: 'center', color: 'text.secondary' }}>{t('servers.empty')}</Typography>
  }

  const actions = (d: VdiDesktopRow) => {
    const ready = d.state === 'ready'
    const maintenance = !!d.server?.maintenance
    const blocked = ready && !maintenance && t('servers.maintenanceFirst')
    const { name } = d
    return (
      <>
        {ready && <RowButton label={t('servers.people')} name={t('servers.peopleOf', { name })} icon='ri-group-line' onClick={() => setPeopleOf(d.id)} />}
        {ready && (maintenance
          ? <RowButton label={t('servers.maintenanceOff')} name={t('servers.maintenanceOffOf', { name })} icon='ri-play-circle-line' onClick={() => onMaintenance(d, false)} />
          : <RowButton label={t('servers.maintenanceOn')} name={t('servers.maintenanceOnOf', { name })} icon='ri-tools-line' onClick={() => onMaintenance(d, true)} />)}
        {(ready || d.state === 'error' || waitsForBoot(d)) && (
          <>
            <RowButton label={t('servers.recreate')} name={t('servers.recreateOf', { name })} icon='ri-refresh-line' blocked={blocked} onClick={() => setRemoval({ server: d, action: 'retry' })} />
            <RowButton label={t('desktops.delete')} name={t('desktops.deleteTitle', { name })} icon='ri-delete-bin-line' blocked={blocked} onClick={() => setRemoval({ server: d, action: 'delete' })} />
          </>
        )}
        {leaving(d) && <RowButton label={t('forget.action', { count: 1 })} icon='ri-link-unlink-m' onClick={() => setForget(d)} />}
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
                    {d.server?.info ? t('servers.sessionsOf', { count: d.server.info.sessions.length, max: pool.sessionsPerServer ?? APPS_LIMITS.defaultSessions }) : '-'}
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

      <ServerSessionsDialog server={people} onClose={() => setPeopleOf(null)} onCloseSession={onCloseSession} />
      <ServerRemovalDialog removal={removal} onClose={() => setRemoval(null)} onRemove={onRemove} />
      <ForgetDialog computers={forget ? [forget] : []} onClose={() => setForget(null)} onForget={() => onForget(forget!)} />
    </>
  )
}
