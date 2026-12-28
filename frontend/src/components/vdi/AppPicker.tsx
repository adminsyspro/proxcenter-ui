'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import {
  Alert, Box, Button, Checkbox, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, FormControlLabel, InputAdornment, TextField, Typography,
} from '@mui/material'

import AppIcon from './AppIcon'
import { busySx, RefusalText } from './PortalFields'
import { commandLine, type VdiProgram } from './types'

/** What the Start menu gave: its programs, or the code of why there are none. */
export type StartMenu = 'loading' | VdiProgram[] | { code: string }

interface Props {
  open: boolean
  menu: StartMenu
  /** The names the applications of the pool have now. */
  taken: string[]
  onRetry: () => void
  onClose: () => void
  /** All of them, or none. Resolves to an error code of the API, or null once published. */
  onPublish: (programs: VdiProgram[]) => Promise<string | null>
}

/** The programs in the Start menu of a server, to publish some. To be keyed by opening. */
export default function AppPicker({ open, menu, taken, onRetry, onClose, onPublish }: Props) {
  const t = useTranslations('vdi')
  const tc = useTranslations('common')
  const [search, setSearch] = useState('')
  const [ticked, setTicked] = useState<VdiProgram[]>([])
  const [refusal, setRefusal] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const programs = Array.isArray(menu) ? menu : []
  const wanted = search.trim().toLowerCase()
  const found = programs.filter(p => p.name.toLowerCase().includes(wanted))
  const names = ticked.map(p => p.name)
  const clashes = [...new Set(names.filter((name, i) => taken.includes(name) || names.indexOf(name) !== i))]
  // The server only looks for those without an icon.
  const lost = [...new Set(ticked.filter(p => !p.icon).map(p => p.name))]

  // Not before the answer: it is said here.
  const close = () => { if (!busy) onClose() }

  /** The same refusal, with the programs it may be about. */
  const named = () => {
    if (refusal === 'name_taken' && clashes.length > 0) return t('apps.menu.nameTaken', { names: clashes.join(', ') })
    if (refusal === 'program_not_found' && lost.length > 0) return t('apps.menu.notFound', { count: lost.length, names: lost.join(', ') })
    return null
  }

  const tick = (program: VdiProgram, on: boolean) => {
    if (busy) return
    setRefusal(null)
    // In the order of the menu, whatever that of the clicks.
    setTicked(cur => programs.filter(p => (p === program ? on : cur.includes(p))))
  }

  const publish = async () => {
    if (busy) return
    setBusy(true)
    setRefusal(null)
    const code = await onPublish(ticked)
    setBusy(false)
    setRefusal(code)
    if (!code) onClose()
  }

  return (
    <Dialog open={open} onClose={close} maxWidth='sm' fullWidth aria-labelledby='vdi-app-picker'>
      <DialogTitle id='vdi-app-picker'>{t('apps.menu.title')}</DialogTitle>
      <DialogContent sx={{ pt: '20px !important', display: 'flex', flexDirection: 'column', gap: 2 }}>
        {/* Always there: a screen reader only announces what changes in it. */}
        <Box role='status' sx={menu === 'loading' ? { display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 1.5, py: 4 } : { position: 'absolute' }}>
          {menu === 'loading' && (
            <>
              <CircularProgress size={20} />
              <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('apps.menu.reading')}</Typography>
            </>
          )}
        </Box>
        {typeof menu === 'object' && 'code' in menu && <Alert severity='error'><RefusalText code={menu.code} about='app' /></Alert>}
        {Array.isArray(menu) && menu.length === 0 && (
          <Alert severity='info'>
            <Box>{t('apps.menu.empty')}</Box>
            <Box>{t('apps.menu.emptyFix')}</Box>
          </Alert>
        )}
        {refusal && (
          <Alert severity='error' sx={{ overflowWrap: 'anywhere' }}>
            {named() ?? <RefusalText code={refusal} about='app' />}
          </Alert>
        )}
        {programs.length > 0 && (
          <>
            <TextField
              size='small' fullWidth value={search} onChange={e => setSearch(e.target.value)} placeholder={tc('search')}
              slotProps={{ htmlInput: { 'aria-label': tc('search') }, input: { startAdornment: <InputAdornment position='start'><i className='ri-search-line' /></InputAdornment> } }}
            />
            <Box
              role='group' aria-labelledby='vdi-app-picker'
              sx={{ display: 'grid', gridTemplateColumns: { xs: 'minmax(0, 1fr)', sm: 'repeat(2, minmax(0, 1fr))' }, columnGap: 1, maxHeight: '50vh', overflowY: 'auto' }}
            >
              {found.map(p => (
                <FormControlLabel
                  key={programs.indexOf(p)}
                  // No negative margin: the scrolling box would cut the check box.
                  sx={{ minWidth: 0, mx: 0 }}
                  disabled={p.known}
                  control={<Checkbox size='small' checked={ticked.includes(p)} onChange={e => tick(p, e.target.checked)} />}
                  label={(
                    <Box title={commandLine(p)} sx={{ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }}>
                      <Box sx={{ display: 'flex', flexShrink: 0, opacity: p.known ? 0.5 : 1 }}><AppIcon icon={p.icon} /></Box>
                      <Box sx={{ minWidth: 0 }}>
                        <Typography variant='body2' noWrap>{p.name}</Typography>
                        {p.known && <Typography variant='caption' noWrap sx={{ display: 'block', lineHeight: 1.3 }}>{t('apps.menu.known')}</Typography>}
                      </Box>
                    </Box>
                  )}
                  slotProps={{ typography: { component: 'div', sx: { minWidth: 0 } } }}
                />
              ))}
              {found.length === 0 && <Typography variant='body2' sx={{ gridColumn: '1 / -1', py: 3, textAlign: 'center', color: 'text.secondary' }}>{tc('noResults')}</Typography>}
            </Box>
          </>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={close} disabled={busy}>{t('common.cancel')}</Button>
        {menu !== 'loading' && programs.length === 0 && <Button variant='contained' onClick={onRetry}>{tc('retry')}</Button>}
        {programs.length > 0 && (
          <Button
            variant='contained' onClick={publish} disabled={ticked.length === 0} aria-disabled={busy || undefined} sx={busySx}
            startIcon={busy ? <CircularProgress size={14} color='inherit' aria-hidden /> : undefined}
          >
            {ticked.length === 0 ? t('apps.publish') : t('apps.publishCount', { count: ticked.length })}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  )
}
