'use client'

import React, { useEffect, useRef, useState } from 'react'

import { useTranslations } from 'next-intl'
import {
  Alert,
  Autocomplete,
  Box,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormHelperText,
  Stack,
  TextField,
  Typography,
} from '@mui/material'

import { isOciFilename, isOciRepository, isOciTag } from '@/lib/oci/reference'

type OciPullDialogProps = {
  open: boolean
  onClose: () => void
  connId: string
  node: string
  storage: string
  /** The pull task ended well: the template is on the storage. */
  onPulled: () => void
}

const storagePath = (connId: string, node: string, storage: string) =>
  `/api/v1/connections/${encodeURIComponent(connId)}/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(storage)}`

async function readError(res: Response): Promise<string> {
  const json = await res.json().catch(() => ({}))
  return json?.error || `HTTP ${res.status}`
}

/**
 * Pull an OCI image into a storage as a container template (Proxmox VE 9.1),
 * the "Pull from OCI Registry" of the Proxmox web interface: a repository,
 * one of its tags, an optional file name. The node itself reaches the
 * registry; the dialog only starts the task.
 */
export default function OciPullDialog({ open, onClose, connId, node, storage, onPulled }: OciPullDialogProps) {
  const t = useTranslations('storage.ociPull')
  const tc = useTranslations('common')

  const [reference, setReference] = useState('')
  const [tag, setTag] = useState('')
  const [filename, setFilename] = useState('')
  const [tags, setTags] = useState<string[] | null>(null)
  const [querying, setQuerying] = useState(false)
  const [pulling, setPulling] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // UPID of the pull task once started, and how it ended.
  const [upid, setUpid] = useState<string | null>(null)
  const [outcome, setOutcome] = useState<'running' | 'done' | 'failed'>('running')
  const [failure, setFailure] = useState<string | null>(null)
  const started = upid !== null
  // The parent hands a new callback on each render: read the latest one
  // without restarting the polling.
  const onPulledRef = useRef(onPulled)
  useEffect(() => { onPulledRef.current = onPulled }, [onPulled])

  // Back to an empty form once the window has closed (its exit transition
  // ended), so the next opening starts afresh.
  const reset = () => {
    setReference('')
    setTag('')
    setFilename('')
    setTags(null)
    setError(null)
    setUpid(null)
    setOutcome('running')
    setFailure(null)
  }

  // Follow the pull task while the window is open: its status only (?log=0),
  // every 3 s, until it stops. Closing the window stops the polling, not the pull.
  useEffect(() => {
    if (!open || !upid || outcome !== 'running') return
    let cancelled = false
    const timer = setInterval(async () => {
      try {
        const res = await fetch(`/api/v1/tasks/${encodeURIComponent(connId)}/${encodeURIComponent(node)}/${encodeURIComponent(upid)}?log=0`, { cache: 'no-store' })
        if (!res.ok) throw new Error(await readError(res))
        const task = await res.json()
        if (cancelled || task?.status !== 'stopped') return
        const exit = String(task.exitstatus || '')
        if (exit === 'OK' || exit.includes('WARNINGS')) {
          setOutcome('done')
          onPulledRef.current()
        } else {
          setOutcome('failed')
          setFailure(task.failureReason || exit || 'unknown error')
        }
      } catch {
        // The task bar still follows it: stop asking here.
        if (!cancelled) clearInterval(timer)
      }
    }, 3000)
    return () => { cancelled = true; clearInterval(timer) }
  }, [open, upid, outcome, connId, node])

  const repository = reference.trim()
  const repositoryValid = isOciRepository(repository)
  const tagValue = tag.trim()
  const filenameValue = filename.trim()
  const filenameValid = !filenameValue || isOciFilename(filenameValue)
  const canPull = repositoryValid && isOciTag(tagValue) && filenameValid && !pulling && !started

  let tagHelper = t('tagHelp')
  if (tagValue && !isOciTag(tagValue)) tagHelper = t('invalidTag')
  else if (tags?.length) tagHelper = t('tagsFound', { count: tags.length })
  else if (tags) tagHelper = t('noTags')

  const queryTags = async () => {
    if (!repositoryValid) return
    setQuerying(true)
    setError(null)
    try {
      const res = await fetch(`${storagePath(connId, node, storage)}/oci-tags?${new URLSearchParams({ reference: repository })}`)
      if (!res.ok) throw new Error(await readError(res))
      const json = await res.json()
      const list: string[] = Array.isArray(json?.data) ? json.data : []
      setTags(list)
      if (!tagValue && list.includes('latest')) setTag('latest')
    } catch (e: any) {
      setTags(null)
      setError(e?.message || String(e))
    } finally {
      setQuerying(false)
    }
  }

  const pull = async () => {
    if (!canPull) return
    setPulling(true)
    setError(null)
    try {
      const res = await fetch(`${storagePath(connId, node, storage)}/oci-pull`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reference: `${repository}:${tagValue}`, ...(filenameValue ? { filename: filenameValue } : {}) }),
      })
      if (!res.ok) throw new Error(await readError(res))
      const json = await res.json()
      setUpid(String(json?.data || ''))
    } catch (e: any) {
      setError(e?.message || String(e))
    } finally {
      setPulling(false)
    }
  }

  return (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth slotProps={{ transition: { onExited: reset } }}>
      <DialogTitle sx={{ fontWeight: 800, display: 'flex', alignItems: 'center', gap: 1, pb: 1 }}>
        <i className="ri-ship-line" style={{ fontSize: 22, opacity: 0.7 }} />
        {t('title')}
      </DialogTitle>
      <DialogContent>
        <Stack spacing={2} sx={{ pt: 1 }}>
          <Box>
            {/* The help text sits under the row, so the button stretches to the field's height. */}
            <Box sx={{ display: 'flex', gap: 1, alignItems: 'stretch' }}>
              <TextField
                label={t('reference')}
                value={reference}
                onChange={e => { setReference(e.target.value); setTags(null) }}
                onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); void queryTags() } }}
                size="small"
                fullWidth
                autoFocus
                disabled={started}
                error={!!repository && !repositoryValid}
                slotProps={{ htmlInput: { spellCheck: false, autoCapitalize: 'off', 'aria-describedby': 'oci-reference-help' } }}
              />
              <Button
                variant="outlined"
                onClick={() => void queryTags()}
                disabled={!repositoryValid || querying || started}
                startIcon={querying ? <CircularProgress size={14} /> : <i className="ri-price-tag-3-line" style={{ fontSize: 16 }} />}
                sx={{ flexShrink: 0, textTransform: 'none' }}
              >
                {t('queryTags')}
              </Button>
            </Box>
            <FormHelperText id="oci-reference-help" error={!!repository && !repositoryValid} sx={{ mx: '14px', mt: '4px' }}>
              {repository && !repositoryValid ? t('invalidReference') : t('referenceHelp')}
            </FormHelperText>
          </Box>

          <Autocomplete
            freeSolo
            options={tags ?? []}
            inputValue={tag}
            onInputChange={(_e, value) => setTag(value)}
            disabled={started}
            renderInput={params => (
              <TextField
                {...params}
                label={t('tag')}
                placeholder={t('tagPlaceholder')}
                size="small"
                error={!!tagValue && !isOciTag(tagValue)}
                helperText={tagHelper}
              />
            )}
          />

          <TextField
            label={`${t('filename')} (${tc('optional')})`}
            value={filename}
            onChange={e => setFilename(e.target.value)}
            size="small"
            fullWidth
            disabled={started}
            placeholder={repositoryValid && isOciTag(tagValue) ? `${repository.split('/').pop()}_${tagValue}` : '<reference>_<tag>'}
            error={!filenameValid}
            helperText={filenameValid ? t('filenameHelp') : t('invalidFilename')}
            slotProps={{ htmlInput: { spellCheck: false } }}
          />

          <Typography variant="caption" sx={{ opacity: 0.6 }}>
            {t('target', { node, storage })}
          </Typography>

          {error && <Alert severity="error">{error}</Alert>}
          {started && outcome === 'running' && (
            <Alert severity="info" icon={<CircularProgress size={18} />}>{t('started', { node })}</Alert>
          )}
          {outcome === 'done' && <Alert severity="success">{t('done')}</Alert>}
          {outcome === 'failed' && <Alert severity="error">{t('failed', { reason: failure || '' })}</Alert>}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{started ? tc('close') : tc('cancel')}</Button>
        {!started && (
          <Button
            variant="contained"
            onClick={() => void pull()}
            disabled={!canPull}
            startIcon={pulling ? <CircularProgress size={14} /> : <i className="ri-download-line" style={{ fontSize: 16 }} />}
          >
            {t('pull')}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  )
}
