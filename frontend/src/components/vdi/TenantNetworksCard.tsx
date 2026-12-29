'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import {
  Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, Table, TableBody, TableCell, TableHead, TableRow, TextField,
  Tooltip, Typography,
} from '@mui/material'

import ListState from './ListState'
import { ROWS_SX } from './OneLine'
import { ErrorText } from './PortalFields'
import { type VdiList, type VdiTenantNetworksRow } from './types'
import { usePaged } from './usePaged'

export type TenantNetworksResult = { ok: true; outsidePools: Array<{ id: string; name: string }> } | { ok: false; code: string }

/** Limit of the API. */
const MAX_NETWORKS = 16

interface Props {
  tenants: VdiList<VdiTenantNetworksRow>
  onSave: (tenantId: string, networks: string[]) => Promise<TenantNetworksResult>
}

/** Provider only (roadmap#285): the networks each tenant may put its RDP desktops in. */
export default function TenantNetworksCard({ tenants, onSave }: Props) {
  const t = useTranslations('vdi')
  const [editing, setEditing] = useState<VdiTenantNetworksRow | null>(null)
  const [text, setText] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [outside, setOutside] = useState<string | null>(null)
  const { rows, pager } = usePaged(typeof tenants === 'string' ? [] : tenants, 'vdi-tenant-networks-pager')

  const networks = text.split(/[\s,]+/).filter(Boolean)
  const tooMany = networks.length > MAX_NETWORKS

  const save = async () => {
    setSaving(true)
    const r = await onSave(editing!.tenantId, networks)
    setSaving(false)
    if (r.ok === false) {
      setError(r.code)
      return
    }
    setOutside(r.outsidePools.length ? r.outsidePools.map(p => p.name).join(', ') : null)
    setEditing(null)
  }

  return (
    <Box>
      <Typography variant='subtitle1' sx={{ fontWeight: 600 }}>{t('tenantNetworks.title')}</Typography>
      <Typography variant='body2' sx={{ color: 'text.secondary', mb: 1 }}>{t('tenantNetworks.help')}</Typography>
      {outside && <Alert severity='warning' sx={{ mb: 1 }} onClose={() => setOutside(null)}>{t('tenantNetworks.outside', { names: outside })}</Alert>}
      {typeof tenants === 'string' ? <ListState state={tenants} /> : tenants.length === 0 ? (
        <Typography variant='body2' sx={{ py: 3, textAlign: 'center', color: 'text.secondary' }}>{t('tenantNetworks.empty')}</Typography>
      ) : (
        <>
          <Table size='small' sx={ROWS_SX}>
            <TableHead>
              <TableRow>
                <TableCell sx={{ width: '25%' }}>{t('tenantNetworks.tenant')}</TableCell>
                <TableCell>{t('tenantNetworks.networks')}</TableCell>
                <TableCell sx={{ width: 56 }} />
              </TableRow>
            </TableHead>
            <TableBody>
              {rows.map(row => (
                <TableRow key={row.tenantId} hover data-testid={`vdi-tenant-networks-${row.tenantId}`}>
                  <TableCell><Typography variant='body2' noWrap>{row.name}</Typography></TableCell>
                  <TableCell>
                    <Typography variant='body2' noWrap title={row.networks.join(', ') || undefined} sx={{ color: row.networks.length ? 'text.primary' : 'text.secondary' }}>
                      {row.networks.length ? row.networks.join(', ') : t('tenantNetworks.none')}
                    </Typography>
                  </TableCell>
                  <TableCell align='right'>
                    <Tooltip title={t('tenantNetworks.edit')}>
                      <IconButton size='small' aria-label={t('tenantNetworks.edit')} onClick={() => { setText(row.networks.join('\n')); setError(null); setEditing(row) }}>
                        <i className='ri-edit-line' />
                      </IconButton>
                    </Tooltip>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {pager}
        </>
      )}

      <Dialog open={!!editing} onClose={() => setEditing(null)} maxWidth='xs' fullWidth>
        <DialogTitle>{editing ? t('tenantNetworks.editTitle', { name: editing.name }) : ''}</DialogTitle>
        <DialogContent sx={{ pt: '20px !important', display: 'flex', flexDirection: 'column', gap: 2 }}>
          {error && <Alert severity='error'><ErrorText code={error} /></Alert>}
          <TextField
            size='small' label={t('tenantNetworks.networks')} value={text} onChange={e => setText(e.target.value)} multiline minRows={3} maxRows={8} fullWidth
            error={tooMany} helperText={tooMany ? t('dialog.desktopNetworksLimit', { max: MAX_NETWORKS }) : t('tenantNetworks.fieldHelp')}
            slotProps={{ htmlInput: { spellCheck: false } }}
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setEditing(null)}>{t('common.cancel')}</Button>
          <Button variant='contained' disabled={saving || tooMany} onClick={save}>{t('common.save')}</Button>
        </DialogActions>
      </Dialog>
    </Box>
  )
}
