'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import {
  Alert, Autocomplete, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, Radio, RadioGroup,
  Stack, Table, TableBody, TableCell, TableHead, TableRow, TextField, Typography,
} from '@mui/material'

import { RowButton } from './desktopCells'
import ListState from './ListState'
import { CellNotes, OneLine, ROWS_SX } from './OneLine'
import { busySx } from './PortalFields'
import { realmLabel, vdiUserLabel, type VdiEntitlementRow, type VdiList, type VdiOptions } from './types'
import { usePaged } from './usePaged'

interface Props {
  /** What the rights are to. */
  name: string
  /** Said when nobody has any. */
  empty: string
  entitlements: VdiList<VdiEntitlementRow>
  /** Offered when they could not be read. */
  onRetry?: () => void
  vdiUsers: VdiOptions['vdiUsers']
  realms: VdiOptions['realms']
  groupsByRealm: VdiOptions['groupsByRealm']
  /** More to say of a right, under who has it. */
  noteOf?: (entitlement: VdiEntitlementRow) => string | null
  /** Resolves to why it was refused, to be shown as it is, or null once added. */
  onAdd: (body: { vdiUserId: string } | { realmId: string; groupRef: string }) => Promise<string | null>
  onRemove: (entitlement: VdiEntitlementRow) => Promise<void>
}

/** Who may get a desktop of a pool, or open an application (roadmap#285): users of the tenant and IdP groups. */
export default function EntitlementsList({ name, empty, entitlements, onRetry, vdiUsers, realms, groupsByRealm, noteOf, onAdd, onRemove }: Props) {
  const t = useTranslations('vdi')
  const [open, setOpen] = useState(false)
  const [kind, setKind] = useState<'user' | 'group'>('user')
  const [vdiUserId, setVdiUserId] = useState('')
  const [realmId, setRealmId] = useState('')
  const [groupRef, setGroupRef] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [removing, setRemoving] = useState<string[]>([])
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
    if (adding) return
    setAdding(true)
    const refusal = await onAdd(kind === 'user' ? { vdiUserId } : { realmId, groupRef: groupRef.trim() })
    setAdding(false)
    if (refusal) setError(refusal)
    else setOpen(false)
  }

  // Not before the answer: it is said here.
  const close = () => { if (!adding) setOpen(false) }

  const remove = async (e: VdiEntitlementRow) => {
    setRemoving(ids => [...ids, e.id])
    await onRemove(e)
    setRemoving(ids => ids.filter(id => id !== e.id))
  }

  return (
    <>
      <Box sx={{ display: 'flex', justifyContent: 'flex-end', mb: 1 }}>
        <Button size='small' variant='contained' startIcon={<i className='ri-add-line' />} onClick={start}>{t('entitlements.add')}</Button>
      </Box>

      {typeof entitlements === 'string' ? <ListState state={entitlements} onRetry={onRetry} /> : entitlements.length === 0 ? (
        <Typography variant='body2' sx={{ py: 4, textAlign: 'center', color: 'text.secondary' }}>{empty}</Typography>
      ) : (
        <>
          <Table size='small' sx={ROWS_SX}>
            <TableHead>
              <TableRow>
                <TableCell sx={{ width: '20%' }}>{t('entitlements.kind')}</TableCell>
                <TableCell>{t('entitlements.who')}</TableCell>
                <TableCell sx={{ width: '25%' }}>{t('entitlements.realm')}</TableCell>
                <TableCell sx={{ width: 56 }} />
              </TableRow>
            </TableHead>
            <TableBody>
              {rows.map(e => {
                const note = noteOf?.(e)
                return (
                  <TableRow key={e.id} hover data-testid={`vdi-entitlement-${e.id}`}>
                    <TableCell>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                        <i className={e.vdiUserId ? 'ri-user-line' : 'ri-group-line'} style={{ fontSize: 16, opacity: 0.8 }} />
                        <Typography variant='body2' noWrap>{e.vdiUserId ? t('entitlements.kindUser') : t('entitlements.kindGroup')}</Typography>
                      </Box>
                    </TableCell>
                    <TableCell>
                      <OneLine>
                        <Typography variant='body2' noWrap title={e.vdiUserName ?? e.groupRef ?? undefined}>{e.vdiUserId ? vdiUserLabel({ email: e.vdiUserEmail ?? '', displayName: e.vdiUserName, realmKind: e.realmKind }) : e.groupRef}</Typography>
                        <CellNotes notes={note ? [{ text: note }] : []} />
                      </OneLine>
                    </TableCell>
                    <TableCell><Typography variant='body2' noWrap>{e.realmName && e.realmKind ? realmLabel(e.realmName, e.realmKind) : ''}</Typography></TableCell>
                    <TableCell align='right'>
                      <RowButton label={t('entitlements.remove')} icon='ri-close-line' busy={removing.includes(e.id)} onClick={() => void remove(e)} />
                    </TableCell>
                  </TableRow>
                )
              })}
            </TableBody>
          </Table>
          {pager}
        </>
      )}

      <Dialog open={open} onClose={close} maxWidth='sm' fullWidth aria-labelledby='vdi-entitlement-add'>
        <DialogTitle id='vdi-entitlement-add' sx={{ overflowWrap: 'anywhere' }}>{t('entitlements.addTitle', { name })}</DialogTitle>
        <DialogContent sx={{ pt: '20px !important' }}>
          <Stack spacing={2}>
            {error && <Alert severity='error' sx={{ whiteSpace: 'pre-line', overflowWrap: 'anywhere' }}>{error}</Alert>}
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
                getOptionKey={u => u.id}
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
          <Button onClick={close} disabled={adding}>{t('common.cancel')}</Button>
          <Button variant='contained' disabled={kind === 'user' ? !vdiUserId : !realmId || !groupRef.trim()} aria-disabled={adding || undefined} sx={busySx} onClick={add}>{t('entitlements.add')}</Button>
        </DialogActions>
      </Dialog>
    </>
  )
}
