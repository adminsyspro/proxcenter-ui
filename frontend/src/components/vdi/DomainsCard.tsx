'use client'

import { useState } from 'react'

import { useLocale, useTranslations } from 'next-intl'
import {
  Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, Table, TableBody, TableCell, TableHead, TableRow, Tooltip, Typography,
} from '@mui/material'

import DomainDialog, { type DomainBody, type DomainRefusal, type DomainTestBody, type DomainTestResult } from './DomainDialog'
import ListState from './ListState'
import { busySx, type CheckChoice, signalSx } from './PortalFields'
import { domainFailureText, type VdiDomainRow, type VdiList } from './types'
import { usePaged } from './usePaged'

interface Props {
  domains: VdiList<VdiDomainRow>
  /** Those a domain may be lent to. */
  tenants: CheckChoice[]
  tenantsMissing: 'loading' | 'error' | null
  /** `domain` null: a new one. Resolves to why it was refused, or null once saved. */
  onSave: (domain: VdiDomainRow | null, body: DomainBody) => Promise<DomainRefusal | null>
  onTest: (body: DomainTestBody) => Promise<DomainTestResult>
  onDelete: (domain: VdiDomainRow) => Promise<DomainRefusal | null>
}

const WIDE = { display: { xs: 'none', md: 'table-cell' } } as const
const NARROW = { display: { xs: 'block', md: 'none' }, color: 'text.secondary', overflowWrap: 'anywhere' } as const

/** Provider only (roadmap#285): the Active Directories Windows desktops may join, and the tenants each is lent to. */
export default function DomainsCard({ domains, tenants, tenantsMissing, onSave, onTest, onDelete }: Props) {
  const t = useTranslations('vdi')
  const locale = useLocale()
  /** As it was when opened: the list is read again under the dialog. */
  const [editing, setEditing] = useState<{ open: boolean; domain: VdiDomainRow | null }>({ open: false, domain: null })
  const [removing, setRemoving] = useState<{ open: boolean; domain: VdiDomainRow | null }>({ open: false, domain: null })
  const [refusal, setRefusal] = useState<DomainRefusal | null>(null)
  const [deleting, setDeleting] = useState(false)
  const { rows, pager } = usePaged(typeof domains === 'string' ? [] : domains, 'vdi-domains-pager')

  /** Not while it is deleted: the answer is for this domain. */
  const closeRemoval = () => { if (!deleting) setRemoving(r => ({ ...r, open: false })) }

  const remove = async () => {
    if (deleting) return
    setDeleting(true)
    const refused = await onDelete(removing.domain!)
    setDeleting(false)
    setRefusal(refused)
    if (!refused) setRemoving(r => ({ ...r, open: false }))
  }

  const refusalText = ({ code, pools }: DomainRefusal) => {
    if (code === 'domain_in_use') return t('domains.deleteInUse', { pools: (pools ?? []).join(', ') })
    return t.has(`domains.errors.${code}` as any) ? t(`domains.errors.${code}` as any) : domainFailureText(t as any, code)
  }

  const when = (iso: string) => new Date(iso).toLocaleString(locale)
  const stateText = ({ state }: VdiDomainRow) => {
    if (state.status === 'trouble') return t('domains.since', { what: t(`domains.trouble.${state.code}`), since: when(state.since) })
    return state.status === 'ok' ? t('domains.lastSignIn', { at: when(state.at) }) : t('domains.notUsedYet')
  }

  return (
    <Box data-testid='vdi-domains'>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
        <Typography variant='subtitle1' sx={{ fontWeight: 600 }}>{t('domains.title')}</Typography>
        <Button size='small' variant='contained' sx={{ ml: 'auto', flexShrink: 0 }} startIcon={<i className='ri-add-line' />} onClick={() => setEditing({ open: true, domain: null })}>
          {t('domains.add')}
        </Button>
      </Box>
      <Typography variant='body2' sx={{ color: 'text.secondary', mb: 1 }}>{t('domains.help')}</Typography>
      {typeof domains === 'string' ? <ListState state={domains} /> : domains.length === 0 ? (
        <Typography variant='body2' sx={{ py: 3, textAlign: 'center', color: 'text.secondary' }}>{t('domains.empty')}</Typography>
      ) : (
        <>
          <Table size='small' sx={{ tableLayout: 'fixed' }}>
            <TableHead>
              <TableRow>
                <TableCell sx={{ width: { md: '20%' } }}>{t('domains.name')}</TableCell>
                <TableCell sx={{ ...WIDE, width: '20%' }}>{t('domains.dnsName')}</TableCell>
                <TableCell sx={WIDE}>{t('domains.controllers')}</TableCell>
                <TableCell sx={{ width: { xs: '34%', md: '24%' } }}>{t('domains.tenants')}</TableCell>
                <TableCell sx={{ width: 88 }} />
              </TableRow>
            </TableHead>
            <TableBody>
              {rows.map(d => (
                <TableRow key={d.id} hover data-testid={`vdi-domain-${d.id}`}>
                  <TableCell>
                    <Typography variant='body2' noWrap title={d.name}>{d.name}</Typography>
                    <Typography variant='caption' sx={NARROW}>{d.dnsName}</Typography>
                    <Typography variant='caption' sx={[{ display: 'block', lineHeight: 1.3, color: 'text.secondary' }, d.state.status === 'trouble' && signalSx('warning')]}>{stateText(d)}</Typography>
                    {d.state.unusable.length > 0 && (
                      <Typography variant='caption' sx={[{ display: 'block', lineHeight: 1.3, overflowWrap: 'anywhere' }, signalSx('warning')]}>{t('domains.unusable', { names: d.state.unusable.join(', ') })}</Typography>
                    )}
                  </TableCell>
                  <TableCell sx={WIDE}><Typography variant='body2' sx={{ overflowWrap: 'anywhere' }}>{d.dnsName}</Typography></TableCell>
                  <TableCell sx={WIDE}><Typography variant='body2' sx={{ overflowWrap: 'anywhere' }}>{d.controllers.join(', ')}</Typography></TableCell>
                  <TableCell>
                    <Typography variant='body2' sx={{ overflowWrap: 'anywhere', color: d.tenants.length ? 'text.primary' : 'text.secondary' }}>
                      {d.tenants.length ? d.tenants.map(x => x.name).join(', ') : t('domains.notLent')}
                    </Typography>
                  </TableCell>
                  <TableCell align='right' sx={{ whiteSpace: 'nowrap', px: 1 }}>
                    <Tooltip title={t('domains.edit')}>
                      <IconButton size='small' aria-label={t('domains.edit')} onClick={() => setEditing({ open: true, domain: d })}><i className='ri-edit-line' /></IconButton>
                    </Tooltip>
                    <Tooltip title={t('domains.delete')}>
                      <IconButton size='small' aria-label={t('domains.delete')} onClick={() => { setRefusal(null); setRemoving({ open: true, domain: d }) }}><i className='ri-delete-bin-line' /></IconButton>
                    </Tooltip>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {pager}
          {domains.map(d => d.state.status === 'trouble' && (
            <Alert key={d.id} severity='warning' sx={{ mt: 1.5 }} data-testid={`vdi-domain-trouble-${d.id}`}>
              <Typography variant='body2' sx={{ fontWeight: 600 }}>{d.name} · {stateText(d)}</Typography>
              <Typography variant='body2'>
                {[t(`domains.failures.${d.state.code}`), d.state.code === 'ad_bind_refused' && t('domains.refusalKept'), t('domains.lastTried', { at: when(d.state.at) })].filter(Boolean).join(' ')}
              </Typography>
            </Alert>
          ))}
        </>
      )}

      <DomainDialog
        open={editing.open} domain={editing.domain} tenants={tenants} tenantsMissing={tenantsMissing}
        onClose={() => setEditing(e => ({ ...e, open: false }))} onSave={body => onSave(editing.domain, body)} onTest={onTest}
      />

      <Dialog open={removing.open} onClose={closeRemoval} maxWidth='xs' fullWidth>
        <DialogTitle>{t('domains.deleteTitle', { name: removing.domain?.name ?? '' })}</DialogTitle>
        <DialogContent sx={{ pt: '20px !important', display: 'flex', flexDirection: 'column', gap: 2 }}>
          {refusal && <Alert severity='error' sx={{ overflowWrap: 'anywhere' }}>{refusalText(refusal)}</Alert>}
          <Typography variant='body2'>{t('domains.deleteConfirm')}</Typography>
        </DialogContent>
        <DialogActions>
          <Button onClick={closeRemoval} disabled={deleting}>{t('common.cancel')}</Button>
          <Button color='error' variant='contained' aria-disabled={deleting || undefined} sx={busySx} onClick={remove}>{t('domains.delete')}</Button>
        </DialogActions>
      </Dialog>
    </Box>
  )
}
