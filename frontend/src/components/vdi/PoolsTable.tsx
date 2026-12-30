'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import {
  Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Tooltip, Typography,
} from '@mui/material'

import ForgetDialog from './ForgetDialog'
import { CellNotes, MAIN_SX, OneLine, ROWS_SX } from './OneLine'
import { busySx } from './PortalFields'
import { machineOf, PREP_ERRORS, TEMPLATE_ERRORS, vdiErrorText, vdiRemedyText, type VdiOptions, type VdiPoolRow } from './types'
import { usePaged } from './usePaged'

interface Props {
  pools: VdiPoolRow[]
  options: VdiOptions | null
  onEdit: (pool: VdiPoolRow) => void
  /** `force`: people are signed in to its servers, or may be, and that was confirmed. Resolves to an error code of the API, or null. */
  onDelete: (pool: VdiPoolRow, force?: boolean) => Promise<string | null>
  /** Gives up on these computers, that cannot leave the domain of the pool. */
  onForget: (pool: VdiPoolRow, desktopIds: string[]) => void
}

/** What the deletion of a pool of applications asks one more word for. */
const DOUBTS: Record<string, 'pools.deleteOccupied' | 'pools.deleteSilent'> = { server_has_sessions: 'pools.deleteOccupied', server_silent: 'pools.deleteSilent' }

const isApps = (p: VdiPoolRow) => p.type === 'apps'
/** What keeps a pool from creating anything is said of servers or of desktops. */
const heldWords = (p: VdiPoolRow) => (isApps(p) ? 'heldServers' : 'held')

function DesktopCounts({ pool: { counts, maxSize, protocols } }: { pool: VdiPoolRow }) {
  const t = useTranslations('vdi')
  return (
    <OneLine>
      <Typography variant='body2' noWrap sx={MAIN_SX}>{t('pools.counts', { ready: counts.ready, assigned: counts.assigned, total: counts.total, max: maxSize })}</Typography>
      {protocols.includes('rdp') && counts.provisioning > 0 && (
        <CellNotes notes={[{ text: t('pools.prepared', { prepared: counts.prepared, total: counts.total }) }]} />
      )}
    </OneLine>
  )
}

/** Servers are shared: none is free nor assigned. */
function ServerCounts({ pool: { counts, maxSize, servers } }: { pool: VdiPoolRow }) {
  const t = useTranslations('vdi')
  const notes = [
    !!servers?.extra && t('pools.serversExtra', { count: servers.extra }),
    !!servers?.maintenance && t('pools.serversMaintenance', { count: servers.maintenance }),
  ].filter((text): text is string => !!text)
  return (
    <OneLine>
      <Typography variant='body2' noWrap sx={MAIN_SX}>{t('pools.servers', { ready: counts.ready, total: maxSize })}</Typography>
      <CellNotes notes={notes.map(text => ({ text }))} />
    </OneLine>
  )
}

/** The pools of the tenant (roadmap#285), one line each. */
export default function PoolsTable({ pools, options, onEdit, onDelete, onForget }: Props) {
  const t = useTranslations('vdi')
  const [toDelete, setToDelete] = useState<VdiPoolRow | null>(null)
  // Those that were shown: more may get stuck while the question is asked.
  const [forget, setForget] = useState<{ pool: VdiPoolRow; computers: Array<{ id: string; name: string }> } | null>(null)
  const [doubt, setDoubt] = useState<string | null>(null)
  const [deleting, setDeleting] = useState(false)
  const { rows, pager } = usePaged(pools, 'vdi-pools-pager')

  if (pools.length === 0) {
    return <Typography variant='body2' sx={{ py: 4, textAlign: 'center', color: 'text.secondary' }}>{t('pools.empty')}</Typography>
  }

  const location = (p: VdiPoolRow) =>
    (p.vdcId ? options?.vdcs.find(v => v.id === p.vdcId)?.name : options?.connections.find(c => c.id === p.connectionId)?.name) ?? '-'
  const domain = (p: VdiPoolRow) => {
    if (!p.domainId) return '-'
    // Nothing to say yet of the domains offered.
    if (!options) return ''
    return options.domains?.find(d => d.id === p.domainId)?.name ?? t('pools.domainUnknown')
  }
  const template = (p: VdiPoolRow) => options?.templates.find(x => x.vmid === p.templateVmid && x.connectionId === p.connectionId)?.name ?? `#${p.templateVmid}`

  const status = (p: VdiPoolRow) => {
    if (p.deletingAt) return t('pools.deleting')
    if (p.lastError) return vdiErrorText(t as any, p.lastError, machineOf(p))
    return p.enabled ? t('pools.enabled') : t('pools.disabled')
  }

  /** What its update to another version is at. */
  const updateNotes = ({ update: u, type }: VdiPoolRow) => {
    if (!u || u.state === 'scheduled' || (u.state === 'running' && u.total === 0)) return []
    const { done, total, error } = u
    return [u.state === 'stopped'
      ? { text: t('pools.updateStopped', { done, total }), help: error && vdiErrorText(t as any, error, machineOf({ type })) }
      : { text: t('pools.updating', { done, total }) }]
  }

  /** What the deletion of a pool waits for once its VMs are gone. */
  const stuck = (p: VdiPoolRow) => (p.deletingAt ? p.stuckComputers ?? [] : [])

  // Not while the answer is awaited: it is for this pool.
  const closeDeletion = () => {
    if (deleting) return
    setDoubt(null)
    setToDelete(null)
  }

  const confirmDeletion = async () => {
    if (deleting || !toDelete) return
    setDeleting(true)
    const code = await (doubt ? onDelete(toDelete, true) : onDelete(toDelete))
    setDeleting(false)
    // Somebody would lose their work: that is asked for itself. The page says any other refusal.
    const ask = code && DOUBTS[code] ? code : null
    setDoubt(ask)
    if (!ask) setToDelete(null)
  }

  const deletionText = (p: VdiPoolRow) => {
    if (isApps(p)) return t('pools.deleteConfirmServers', { count: p.counts.total })
    return t(p.domainId ? 'pools.deleteConfirmDomain' : 'pools.deleteConfirm', { count: p.counts.total })
  }

  return (
    <>
      <TableContainer>
        <Table size='small' sx={{ ...ROWS_SX, minWidth: 1100, '& .MuiTableCell-root': { px: 1 } }}>
          <TableHead>
            <TableRow>
              <TableCell sx={{ width: '15%' }}>{t('pools.name')}</TableCell>
              <TableCell sx={{ width: 100 }}>{t('pools.type')}</TableCell>
              <TableCell sx={{ width: '11%' }}>{t('dialog.domain')}</TableCell>
              <TableCell sx={{ width: '10%' }}>{t('pools.location')}</TableCell>
              <TableCell sx={{ width: '13%' }}>{t('pools.template')}</TableCell>
              <TableCell sx={{ width: '17%' }}>{t('pools.desktops')}</TableCell>
              <TableCell>{t('pools.status')}</TableCell>
              <TableCell sx={{ width: 88 }} />
            </TableRow>
          </TableHead>
          <TableBody>
            {rows.map(p => (
                <TableRow key={p.id} hover data-testid={`vdi-pool-${p.id}`}>
                  <TableCell>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
                      <i className={isApps(p) ? 'ri-apps-2-line' : 'ri-macbook-line'} style={{ fontSize: 16, opacity: 0.8 }} />
                      <Typography variant='body2' noWrap title={p.name} sx={{ fontWeight: 600 }}>{p.name}</Typography>
                    </Box>
                  </TableCell>
                  <TableCell><Typography variant='body2' noWrap>{t(`pools.types.${p.type ?? 'persistent'}`)}</Typography></TableCell>
                  <TableCell><Typography variant='body2' noWrap title={domain(p)}>{domain(p)}</Typography></TableCell>
                  <TableCell><Typography variant='body2' noWrap>{location(p)}</Typography></TableCell>
                  <TableCell><Typography variant='body2' noWrap>{template(p)}</Typography></TableCell>
                  <TableCell>{isApps(p) ? <ServerCounts pool={p} /> : <DesktopCounts pool={p} />}</TableCell>
                  <TableCell>
                    <OneLine>
                      <Typography variant='body2' noWrap title={status(p)} sx={{ ...(!p.lastError && MAIN_SX), color: p.lastError ? 'error.main' : p.enabled ? 'text.primary' : 'text.secondary' }}>{status(p)}</Typography>
                      {!p.deletingAt && <CellNotes tone={p.update?.state === 'stopped' ? 'warning' : undefined} notes={updateNotes(p)} />}
                      <CellNotes tone='warning' notes={stuck(p).length > 0 ? [{ text: t('pools.stuck', { count: stuck(p).length }) }] : []} />
                    </OneLine>
                  </TableCell>
                  <TableCell align='right' sx={{ whiteSpace: 'nowrap' }}>
                    <Tooltip title={t('pools.edit')}>
                      <span>
                        <IconButton size='small' aria-label={t('pools.edit')} disabled={!!p.deletingAt} onClick={() => onEdit(p)}>
                          <i className='ri-edit-line' />
                        </IconButton>
                      </span>
                    </Tooltip>
                    <Tooltip title={t('pools.delete')}>
                      <span>
                        <IconButton size='small' aria-label={t('pools.delete')} disabled={!!p.deletingAt} onClick={() => setToDelete(p)}>
                          <i className='ri-delete-bin-line' />
                        </IconButton>
                      </span>
                    </Tooltip>
                  </TableCell>
                </TableRow>
            ))}
          </TableBody>
        </Table>
      </TableContainer>
      {pager}
      {pools.filter(p => p.lastError && (PREP_ERRORS.includes(p.lastError) || p.lastError === 'rdp_name_pattern')).map(p => (
        <Alert key={p.id} severity='warning' sx={{ mt: 1.5 }} data-testid={`vdi-pool-held-${p.id}`}>
          <Typography variant='body2' sx={{ fontWeight: 600 }}>{t(`pools.${heldWords(p)}${p.lastError === 'rdp_name_pattern' ? 'Names' : ''}`, { name: p.name, error: vdiErrorText(t as any, p.lastError, machineOf(p)) })}</Typography>
          <Typography variant='body2'>
            {[
              vdiRemedyText(t as any, p.lastError!, machineOf(p)),
              // A wrong template cannot be fixed in its pool; the other causes can.
              TEMPLATE_ERRORS.includes(p.lastError!) ? t(`pools.${heldWords(p)}Pool`) : PREP_ERRORS.includes(p.lastError!) && t(`pools.${heldWords(p)}Fix`),
            ].filter(Boolean).join(' ')}
          </Typography>
        </Alert>
      ))}

      {pools.filter(p => stuck(p).length > 0).map(p => (
        <Alert key={p.id} severity='warning' sx={{ mt: 1.5 }} data-testid={`vdi-pool-stuck-${p.id}`}>
          <Typography variant='body2' sx={{ fontWeight: 600 }}>{t('pools.stuckTitle', { name: p.name, count: stuck(p).length })}</Typography>
          <Typography variant='body2'>{t('pools.stuckFix')}</Typography>
          <Button size='small' color='inherit' variant='outlined' sx={{ mt: 1 }} onClick={() => setForget({ pool: p, computers: stuck(p) })}>{t('forget.action', { count: stuck(p).length })}</Button>
        </Alert>
      ))}
      <ForgetDialog computers={forget?.computers ?? []} onClose={() => setForget(null)} onForget={() => onForget(forget!.pool, forget!.computers.map(c => c.id))} />

      <Dialog open={!!toDelete} onClose={closeDeletion} maxWidth='xs' fullWidth>
        <DialogTitle>{toDelete ? t('pools.deleteTitle', { name: toDelete.name }) : ''}</DialogTitle>
        <DialogContent sx={{ pt: '20px !important', display: 'flex', flexDirection: 'column', gap: 2 }}>
          {doubt && <Alert severity='warning'>{t(DOUBTS[doubt])}</Alert>}
          <Typography variant='body2'>{toDelete ? deletionText(toDelete) : ''}</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={closeDeletion} disabled={deleting}>{t('common.cancel')}</Button>
          <Button color='error' variant='contained' aria-disabled={deleting || undefined} sx={busySx} onClick={confirmDeletion}>
            {t(doubt ? 'pools.deleteAnyway' : 'pools.delete')}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  )
}
