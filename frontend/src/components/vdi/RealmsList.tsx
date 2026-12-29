'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import {
  Alert, Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, MenuItem, Table, TableBody, TableCell, TableHead, TableRow, TextField, Tooltip, Typography,
} from '@mui/material'

import CopyButton from './CopyButton'
import ListState from './ListState'
import { ROWS_SX } from './OneLine'
import { signalSx } from './PortalFields'
import RealmDialog, { type RealmCreateBody, type RealmPatchBody } from './RealmDialog'
import { SMALL_SELECT_SX, vdiErrorText, type VdiRealmList, type VdiRealmRow } from './types'
import { usePaged } from './usePaged'

interface Props {
  realms: VdiRealmList
  /** Tenants the caller may manage realms of: a picker shows when there is more than one (the provider). */
  tenants: Array<{ id: string; name: string }>
  tenantId: string
  onTenant: (tenantId: string) => void
  /** Each resolves to an error code of the API, or null once done. */
  onCreate: (body: RealmCreateBody) => Promise<string | null>
  onUpdate: (realm: VdiRealmRow, body: RealmPatchBody) => Promise<string | null>
  onDelete: (realm: VdiRealmRow) => Promise<string | null>
}

/**
 * The realms (identity sources the portals authenticate against) of a tenant
 * (roadmap#285): their id, which a portal's configuration names, the portals
 * that serve each, how many desktop users it holds, and their creation, edition and deletion.
 */
export default function RealmsList({ realms, tenants, tenantId, onTenant, onCreate, onUpdate, onDelete }: Props) {
  const t = useTranslations('vdi')
  const { rows, pager } = usePaged(typeof realms === 'string' ? [] : realms, 'vdi-realms-pager')
  const [dialog, setDialog] = useState<{ open: boolean; realm: VdiRealmRow | null }>({ open: false, realm: null })
  const [remove, setRemove] = useState<VdiRealmRow | null>(null)
  const [removeError, setRemoveError] = useState<string | null>(null)
  const [removing, setRemoving] = useState(false)
  const tenantName = (id: string) => tenants.find(x => x.id === id)?.name ?? id

  /** The provider reads which portals serve a realm, a tenant how many. */
  const portalsCell = (r: VdiRealmRow) => {
    if (r.portalCount === 0) return <Typography variant='body2' noWrap title={t('realms.noPortal')} sx={signalSx('warning')}>{t('realms.noPortal')}</Typography>
    const names = r.portals?.map(p => p.name).join(', ')
    return <Typography variant='body2' noWrap title={names}>{names ?? r.portalCount}</Typography>
  }

  const save = (body: RealmCreateBody | RealmPatchBody) =>
    dialog.realm ? onUpdate(dialog.realm, body as RealmPatchBody) : onCreate(body as RealmCreateBody)

  const askRemove = (r: VdiRealmRow) => {
    setRemoveError(null)
    setRemove(r)
  }

  const confirmRemove = async () => {
    if (!remove) return
    setRemoving(true)
    const code = await onDelete(remove)
    setRemoving(false)
    if (code) setRemoveError(code)
    else setRemove(null)
  }

  return (
    <Box data-testid='vdi-realms'>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 2, mb: 1 }}>
        <Typography variant='subtitle1' sx={{ fontWeight: 600 }}>{t('realms.title')}</Typography>
        <Box sx={{ ml: 'auto', display: 'flex', alignItems: 'center', gap: 2 }}>
          {tenants.length > 1 && (
            <TextField select size='small' sx={{ ...SMALL_SELECT_SX, minWidth: 200 }} label={t('realms.tenant')} value={tenantId} onChange={e => onTenant(e.target.value)}>
              {tenants.map(x => <MenuItem key={x.id} value={x.id}>{x.name}</MenuItem>)}
            </TextField>
          )}
          <Button size='small' variant='contained' startIcon={<i className='ri-add-line' />} onClick={() => setDialog({ open: true, realm: null })}>{t('realms.add')}</Button>
        </Box>
      </Box>
      {typeof realms === 'string' ? <ListState state={realms} /> : realms.length === 0 ? (
        <Typography variant='body2' sx={{ py: 3, textAlign: 'center', color: 'text.secondary' }}>{t('realms.empty')}</Typography>
      ) : (
        <>
          <Table size='small' sx={ROWS_SX}>
            <TableHead>
              <TableRow>
                <TableCell>{t('realms.name')}</TableCell>
                <TableCell sx={{ width: '22%' }}>{t('realms.id')}</TableCell>
                <TableCell sx={{ width: '8%' }}>{t('realms.kind')}</TableCell>
                <TableCell sx={{ width: '14%' }}>{t('realms.tenant')}</TableCell>
                <TableCell sx={{ width: '18%' }}>{t('realms.portals')}</TableCell>
                <TableCell sx={{ width: '10%' }}>{t('realms.users')}</TableCell>
                <TableCell sx={{ width: 96 }} />
              </TableRow>
            </TableHead>
            <TableBody>
              {rows.map(r => (
                <TableRow key={r.id} hover data-testid={`vdi-realm-${r.id}`}>
                  <TableCell>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
                      <i className='ri-team-line' style={{ fontSize: 16, opacity: 0.8 }} />
                      <Typography variant='body2' noWrap sx={{ color: r.enabled ? 'text.primary' : 'text.disabled' }}>{r.name}</Typography>
                      {!r.enabled && <Chip size='small' variant='outlined' label={t('realms.disabled')} />}
                    </Box>
                  </TableCell>
                  <TableCell>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.25, minWidth: 0 }}>
                      <Typography variant='body2' noWrap title={r.id} sx={{ fontFamily: 'monospace', fontSize: '0.75rem', minWidth: 0 }}>{r.id}</Typography>
                      <CopyButton text={r.id} label={t('realms.copyId')} />
                    </Box>
                  </TableCell>
                  <TableCell><Typography variant='body2' noWrap>{t(`realms.kinds.${r.kind}`)}</Typography></TableCell>
                  <TableCell><Typography variant='body2' noWrap>{tenantName(r.tenantId)}</Typography></TableCell>
                  <TableCell>{portalsCell(r)}</TableCell>
                  <TableCell><Typography variant='body2' noWrap>{r.userCount}</Typography></TableCell>
                  <TableCell align='right' sx={{ whiteSpace: 'nowrap' }}>
                    <Tooltip title={t('realms.edit')}>
                      <IconButton size='small' aria-label={t('realms.edit')} onClick={() => setDialog({ open: true, realm: r })}><i className='ri-edit-line' /></IconButton>
                    </Tooltip>
                    <Tooltip title={t('realms.delete')}>
                      <IconButton size='small' aria-label={t('realms.delete')} onClick={() => askRemove(r)}><i className='ri-delete-bin-line' /></IconButton>
                    </Tooltip>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {pager}
        </>
      )}

      <RealmDialog open={dialog.open} realm={dialog.realm} onClose={() => setDialog({ open: false, realm: null })} onSubmit={save} />

      <Dialog open={!!remove} onClose={() => setRemove(null)} maxWidth='xs' fullWidth>
        <DialogTitle>{remove ? t('realms.deleteTitle', { name: remove.name }) : ''}</DialogTitle>
        <DialogContent sx={{ pt: '20px !important', display: 'flex', flexDirection: 'column', gap: 2 }}>
          {removeError && <Alert severity='error'>{vdiErrorText(t as any, removeError)}</Alert>}
          <Typography variant='body2'>{t('realms.deleteConfirm', { count: remove?.userCount ?? 0 })}</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setRemove(null)}>{t('common.cancel')}</Button>
          <Button color='error' variant='contained' disabled={removing} onClick={confirmRemove}>{t('realms.delete')}</Button>
        </DialogActions>
      </Dialog>
    </Box>
  )
}
