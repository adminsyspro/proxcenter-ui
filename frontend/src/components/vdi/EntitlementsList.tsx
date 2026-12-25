'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import {
  Alert, Autocomplete, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, IconButton, Radio, RadioGroup,
  Stack, Table, TableBody, TableCell, TableHead, TableRow, TextField, Tooltip, Typography,
} from '@mui/material'

import ListState from './ListState'
import { realmLabel, vdiErrorText, vdiUserLabel, type VdiEntitlementRow, type VdiList, type VdiOptions } from './types'
import { usePaged } from './usePaged'

interface Props {
  poolName: string
  entitlements: VdiList<VdiEntitlementRow>
  vdiUsers: VdiOptions['vdiUsers']
  realms: VdiOptions['realms']
  groupsByRealm: VdiOptions['groupsByRealm']
  /** Resolves to an error code of the API, or null once added. */
  onAdd: (body: { vdiUserId: string } | { realmId: string; groupRef: string }) => Promise<string | null>
  onRemove: (entitlement: VdiEntitlementRow) => void
}

/** Who may get a desktop of a pool (roadmap#285): users of the tenant and IdP groups. */
export default function EntitlementsList({ poolName, entitlements, vdiUsers, realms, groupsByRealm, onAdd, onRemove }: Props) {
  const t = useTranslations('vdi')
  const [open, setOpen] = useState(false)
  const [kind, setKind] = useState<'user' | 'group'>('user')
  const [vdiUserId, setVdiUserId] = useState('')
  const [realmId, setRealmId] = useState('')
  const [groupRef, setGroupRef] = useState('')
  const [error, setError] = useState<string | null>(null)
  const realm = realms.find(r => r.id === realmId)
  const { rows, pager } = usePaged(typeof entitlements === 'string' ? [] : entitlements, 'vdi-entitlements-pager')

  const start = () => {
    setKind('user')
    setVdiUserId(vdiUsers[0]?.id ?? '')
    setRealmId(realms[0]?.id ?? '')
    setGroupRef('')
    setError(null)
    setOpen(true)
  }

  const add = async () => {
    const code = await onAdd(kind === 'user' ? { vdiUserId } : { realmId, groupRef: groupRef.trim() })
    if (code) setError(code)
    else setOpen(false)
  }

  return (
    <>
      <Box sx={{ display: 'flex', justifyContent: 'flex-end', mb: 1 }}>
        <Button size='small' variant='contained' startIcon={<i className='ri-add-line' />} onClick={start}>{t('entitlements.add')}</Button>
      </Box>

      {typeof entitlements === 'string' ? <ListState state={entitlements} /> : entitlements.length === 0 ? (
        <Typography variant='body2' sx={{ py: 4, textAlign: 'center', color: 'text.secondary' }}>{t('entitlements.empty')}</Typography>
      ) : (
        <>
          <Table size='small' sx={{ tableLayout: 'fixed' }}>
            <TableHead>
              <TableRow>
                <TableCell sx={{ width: '20%' }}>{t('entitlements.kind')}</TableCell>
                <TableCell>{t('entitlements.who')}</TableCell>
                <TableCell sx={{ width: '25%' }}>{t('entitlements.realm')}</TableCell>
                <TableCell sx={{ width: 56 }} />
              </TableRow>
            </TableHead>
            <TableBody>
              {rows.map(e => (
                <TableRow key={e.id} hover data-testid={`vdi-entitlement-${e.id}`}>
                  <TableCell>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                      <i className={e.vdiUserId ? 'ri-user-line' : 'ri-group-line'} style={{ fontSize: 16, opacity: 0.8 }} />
                      <Typography variant='body2' noWrap>{e.vdiUserId ? t('entitlements.kindUser') : t('entitlements.kindGroup')}</Typography>
                    </Box>
                  </TableCell>
                  <TableCell><Typography variant='body2' noWrap title={e.vdiUserName ?? e.groupRef ?? undefined}>{e.vdiUserEmail ? vdiUserLabel({ email: e.vdiUserEmail, realmKind: e.realmKind }) : e.groupRef}</Typography></TableCell>
                  <TableCell><Typography variant='body2' noWrap>{e.realmName && e.realmKind ? realmLabel(e.realmName, e.realmKind) : ''}</Typography></TableCell>
                  <TableCell align='right'>
                    <Tooltip title={t('entitlements.remove')}>
                      <IconButton size='small' aria-label={t('entitlements.remove')} onClick={() => onRemove(e)}><i className='ri-close-line' /></IconButton>
                    </Tooltip>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {pager}
        </>
      )}

      <Dialog open={open} onClose={() => setOpen(false)} maxWidth='sm' fullWidth>
        <DialogTitle>{t('entitlements.addTitle', { name: poolName })}</DialogTitle>
        <DialogContent sx={{ pt: '20px !important' }}>
          <Stack spacing={2}>
            {error && <Alert severity='error'>{vdiErrorText(t as any, error)}</Alert>}
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
              <Typography variant='body2' sx={{ minWidth: 120, color: 'text.secondary' }}>{t('entitlements.kind')}</Typography>
              <RadioGroup row value={kind} onChange={e => setKind(e.target.value as 'user' | 'group')}>
                <FormControlLabel value='user' control={<Radio size='small' />} label={t('entitlements.kindUser')} />
                <FormControlLabel value='group' control={<Radio size='small' />} label={t('entitlements.kindGroup')} />
              </RadioGroup>
            </Box>
            {kind === 'user' ? (
              <Autocomplete
                options={vdiUsers}
                value={vdiUsers.find(u => u.id === vdiUserId) ?? null}
                onChange={(_e, u) => setVdiUserId(u?.id ?? '')}
                getOptionLabel={u => vdiUserLabel(u)}
                isOptionEqualToValue={(a, b) => a.id === b.id}
                renderInput={params => <TextField {...params} size='small' label={t('entitlements.who')} />}
              />
            ) : (
              <>
                <Autocomplete
                  disableClearable
                  options={realms}
                  value={realm ?? (null as unknown as VdiOptions['realms'][number])}
                  onChange={(_e, r) => { setRealmId(r.id); setGroupRef('') }}
                  getOptionLabel={r => realmLabel(r.name, r.kind)}
                  isOptionEqualToValue={(a, b) => a.id === b.id}
                  renderInput={params => <TextField {...params} size='small' label={t('entitlements.realm')} />}
                />
                <Autocomplete
                  freeSolo
                  options={groupsByRealm[realmId] ?? []}
                  inputValue={groupRef}
                  onInputChange={(_e, v) => setGroupRef(v)}
                  renderInput={params => <TextField {...params} size='small' label={t('entitlements.who')} helperText={realm ? t(realm.kind === 'oidc' ? 'entitlements.groupHelpOidc' : 'entitlements.groupHelpLdap') : undefined} />}
                />
              </>
            )}
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setOpen(false)}>{t('common.cancel')}</Button>
          <Button variant='contained' disabled={kind === 'user' ? !vdiUserId : !realmId || !groupRef.trim()} onClick={add}>{t('entitlements.add')}</Button>
        </DialogActions>
      </Dialog>
    </>
  )
}
