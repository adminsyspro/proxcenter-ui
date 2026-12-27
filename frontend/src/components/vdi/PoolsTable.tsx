'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import {
  Alert, Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, Table, TableBody, TableCell, TableContainer, TableHead, TableRow, Tooltip, Typography,
} from '@mui/material'

import ForgetDialog from './ForgetDialog'
import { signalSx } from './PortalFields'
import { PREP_ERRORS, TEMPLATE_ERRORS, vdiErrorText, type VdiOptions, type VdiPoolRow } from './types'
import { usePaged } from './usePaged'

interface Props {
  pools: VdiPoolRow[]
  options: VdiOptions | null
  onEdit: (pool: VdiPoolRow) => void
  onDelete: (pool: VdiPoolRow) => void
  /** Gives up on these computers, that cannot leave the domain of the pool. */
  onForget: (pool: VdiPoolRow, desktopIds: string[]) => void
}

/** The pools of the tenant (roadmap#285), one line each. */
export default function PoolsTable({ pools, options, onEdit, onDelete, onForget }: Props) {
  const t = useTranslations('vdi')
  const [toDelete, setToDelete] = useState<VdiPoolRow | null>(null)
  // Those that were shown: more may get stuck while the question is asked.
  const [forget, setForget] = useState<{ pool: VdiPoolRow; computers: Array<{ id: string; name: string }> } | null>(null)
  const { rows, pager } = usePaged(pools, 'vdi-pools-pager')

  if (pools.length === 0) {
    return <Typography variant='body2' sx={{ py: 4, textAlign: 'center', color: 'text.secondary' }}>{t('pools.empty')}</Typography>
  }

  const location = (p: VdiPoolRow) =>
    (p.vdcId ? options?.vdcs.find(v => v.id === p.vdcId)?.name : options?.connections.find(c => c.id === p.connectionId)?.name) ?? '-'
  const domain = (p: VdiPoolRow) => {
    // Nothing to say yet of the domains offered.
    if (!p.domainId || !options) return null
    const known = options.domains?.find(d => d.id === p.domainId)
    return known ? t('pools.domain', { name: known.name }) : t('pools.domainUnknown')
  }
  const template = (p: VdiPoolRow) => options?.templates.find(x => x.vmid === p.templateVmid && x.connectionId === p.connectionId)?.name ?? `#${p.templateVmid}`

  /** What the deletion of a pool waits for once its VMs are gone. */
  const stuck = (p: VdiPoolRow) => (p.deletingAt ? p.stuckComputers ?? [] : [])

  return (
    <>
      <TableContainer>
        <Table size='small' sx={{ tableLayout: 'fixed', minWidth: 760 }}>
          <TableHead>
            <TableRow>
              <TableCell sx={{ width: '22%' }}>{t('pools.name')}</TableCell>
              <TableCell sx={{ width: '14%' }}>{t('pools.location')}</TableCell>
              <TableCell sx={{ width: '16%' }}>{t('pools.template')}</TableCell>
              <TableCell sx={{ width: '20%' }}>{t('pools.desktops')}</TableCell>
              <TableCell>{t('pools.status')}</TableCell>
              <TableCell sx={{ width: 88 }} />
            </TableRow>
          </TableHead>
          <TableBody>
            {rows.map(p => (
                <TableRow key={p.id} hover data-testid={`vdi-pool-${p.id}`}>
                  <TableCell>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
                      <i className='ri-macbook-line' style={{ fontSize: 16, opacity: 0.8 }} />
                      <Typography variant='body2' noWrap sx={{ fontWeight: 600 }}>{p.name}</Typography>
                    </Box>
                    {domain(p) && <Typography variant='caption' noWrap sx={{ display: 'block', pl: '20px', color: 'text.secondary' }}>{domain(p)}</Typography>}
                  </TableCell>
                  <TableCell><Typography variant='body2' noWrap>{location(p)}</Typography></TableCell>
                  <TableCell><Typography variant='body2' noWrap>{template(p)}</Typography></TableCell>
                  <TableCell>
                    <Typography variant='body2' noWrap>
                      {t('pools.counts', { ready: p.counts.ready, assigned: p.counts.assigned, total: p.counts.total, max: p.maxSize })}
                    </Typography>
                    {p.protocols.includes('rdp') && p.counts.provisioning > 0 && (
                      <Typography variant='body2' noWrap>{t('pools.prepared', { prepared: p.counts.prepared, total: p.counts.total })}</Typography>
                    )}
                  </TableCell>
                  <TableCell>
                    <Typography variant='body2' noWrap={!p.lastError} sx={{ color: p.lastError ? 'error.main' : p.enabled ? 'text.primary' : 'text.secondary' }}>
                      {p.deletingAt ? t('pools.deleting') : p.lastError ? vdiErrorText(t as any, p.lastError) : p.enabled ? t('pools.enabled') : t('pools.disabled')}
                    </Typography>
                    {!p.protocols.includes('rdp') && (
                      <Tooltip title={t('pools.toPrepareHelp')} describeChild>
                        <Chip size='small' variant='outlined' color='warning' tabIndex={0} icon={<i className='ri-tools-line' />} label={t('pools.toPrepare')} sx={{ mt: 0.5, maxWidth: '100%', height: 'auto', py: 0.25, '& .MuiChip-label': { whiteSpace: 'normal' } }} />
                      </Tooltip>
                    )}
                    {stuck(p).length > 0 && <Typography variant='caption' sx={[{ display: 'block', lineHeight: 1.3 }, signalSx('warning')]}>{t('pools.stuck', { count: stuck(p).length })}</Typography>}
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
          <Typography variant='body2' sx={{ fontWeight: 600 }}>{t(p.lastError === 'rdp_name_pattern' ? 'pools.heldNames' : 'pools.held', { name: p.name, error: vdiErrorText(t as any, p.lastError) })}</Typography>
          <Typography variant='body2'>
            {[
              t(`remedies.${p.lastError}`),
              // A wrong template cannot be fixed in its pool; the other causes can.
              TEMPLATE_ERRORS.includes(p.lastError!) ? t('pools.heldPool') : PREP_ERRORS.includes(p.lastError!) && t('pools.heldFix'),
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

      <Dialog open={!!toDelete} onClose={() => setToDelete(null)} maxWidth='xs' fullWidth>
        <DialogTitle>{toDelete ? t('pools.deleteTitle', { name: toDelete.name }) : ''}</DialogTitle>
        <DialogContent sx={{ pt: '20px !important' }}>
          <Typography variant='body2'>{toDelete ? t(toDelete.domainId ? 'pools.deleteConfirmDomain' : 'pools.deleteConfirm', { count: toDelete.counts.total }) : ''}</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setToDelete(null)}>{t('common.cancel')}</Button>
          <Button
            color='error'
            variant='contained'
            onClick={() => {
              if (toDelete) onDelete(toDelete)
              setToDelete(null)
            }}
          >
            {t('pools.delete')}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  )
}
