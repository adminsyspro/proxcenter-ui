'use client'

import { useState } from 'react'

import { useTranslations } from 'next-intl'
import { Alert, Button, CircularProgress, Dialog, DialogActions, DialogContent, DialogTitle, Stack, TextField } from '@mui/material'

import { APP_NAME_MAX, hasHiddenChars, isAppName, isProgramArgs, isProgramPath, PROGRAM_ARGS_MAX, PROGRAM_PATH_MAX } from '@/lib/vdi/appFields'

import { busySx, RefusalText } from './PortalFields'
import type { VdiAppRow } from './types'

export type AppBody = Pick<VdiAppRow, 'name' | 'path' | 'args'>

interface Props {
  open: boolean
  /** The one to change; null: one to add. */
  app: VdiAppRow | null
  onClose: () => void
  /** Only what was changed when there is an `app`, the whole otherwise. Resolves to an error code of the API, or null once saved. */
  onSubmit: (body: Partial<AppBody>) => Promise<string | null>
}

/** A published application, by its program. To be keyed by opening: it starts from what is stored then. */
export default function AppDialog({ open, app, onClose, onSubmit }: Props) {
  const t = useTranslations('vdi')
  const [name, setName] = useState(app?.name ?? '')
  const [path, setPath] = useState(app?.path ?? '')
  const [args, setArgs] = useState(app?.args ?? '')
  const [refusal, setRefusal] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const body: AppBody = { name: name.trim(), path: path.trim(), args: args.trim() || null }
  const textProblem = (value: string, valid: boolean, max: number) => {
    if (!value || valid) return null
    if (value.length > max) return t('apps.tooLong', { max })
    // Only a path has to be more than visible.
    return hasHiddenChars(value) ? t('apps.hidden') : t('apps.pathInvalid')
  }
  const problems = {
    name: textProblem(body.name, isAppName(body.name), APP_NAME_MAX),
    path: textProblem(body.path, isProgramPath(body.path), PROGRAM_PATH_MAX),
    args: textProblem(body.args ?? '', isProgramArgs(body.args ?? ''), PROGRAM_ARGS_MAX),
  }
  const incomplete = !body.name || !body.path || Object.values(problems).some(Boolean)

  // Not before the answer: a server may be looking for the program.
  const close = () => { if (!busy) onClose() }

  const submit = async () => {
    if (busy) return
    const changed = app ? Object.fromEntries(Object.entries(body).filter(([key, value]) => value !== app[key as keyof AppBody])) : body
    if (Object.keys(changed).length === 0) return onClose()
    setBusy(true)
    setRefusal(null)
    const code = await onSubmit(changed)
    setBusy(false)
    setRefusal(code)
    if (!code) onClose()
  }

  const field = (label: string, value: string, onChange: (value: string) => void, problem: string | null) => (
    <TextField
      size='small' fullWidth label={label} value={value} onChange={e => onChange(e.target.value)} error={!!problem} helperText={problem}
      slotProps={{ htmlInput: { spellCheck: false }, formHelperText: { sx: { overflowWrap: 'anywhere' } } }}
    />
  )

  return (
    <Dialog open={open} onClose={close} maxWidth='sm' fullWidth aria-labelledby='vdi-app-edit'>
      <DialogTitle id='vdi-app-edit' sx={{ overflowWrap: 'anywhere' }}>{app ? t('apps.editOf', { name: app.name }) : t('apps.addTitle')}</DialogTitle>
      <DialogContent sx={{ pt: '20px !important' }}>
        <Stack spacing={2.5}>
          {refusal && <Alert severity='error'><RefusalText code={refusal} about='app' /></Alert>}
          {field(t('pools.name'), name, setName, problems.name)}
          {field(t('apps.path'), path, setPath, problems.path)}
          {field(t('apps.args'), args, setArgs, problems.args)}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={close} disabled={busy}>{t('common.cancel')}</Button>
        <Button
          variant='contained' onClick={submit} disabled={incomplete} aria-disabled={busy || undefined} sx={busySx}
          startIcon={busy ? <CircularProgress size={14} color='inherit' aria-hidden /> : undefined}
        >
          {t(app ? 'common.save' : 'apps.publish')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
