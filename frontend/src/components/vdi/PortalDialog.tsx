'use client'

import { useEffect, useRef, useState } from 'react'

import { useTranslations } from 'next-intl'
import { Alert, Box, Button, Dialog, DialogActions, DialogContent, DialogTitle, Stack, TextField, Typography } from '@mui/material'

import CopyButton from './CopyButton'
import { RdpSourcesField, RealmChecks, SourcesField, sourcesProblem, splitSources, type CheckChoice } from './PortalFields'
import { vdiErrorText, type VdiPortalRow } from './types'

export interface PortalBody {
  name: string
  publicKey: string
  /** At least one. */
  allowedCidrs: string[]
  /** The addresses the desktops see it come from; empty: any may reach them. */
  rdpSources: string[]
  /** Empty until a realm exists: nobody signs in through the portal before. */
  realmIds: string[]
}

export type PairResult = { ok: true; portal: VdiPortalRow } | { ok: false; code: string }

/** What the portal configuration needs of the broker: its address (null when VDI_BROKER_PORT is unset) and its fingerprint. */
export interface PairBroker {
  url: string | null
  fingerprint: string
}

interface Props {
  open: boolean
  broker: PairBroker | null
  /** As in RdpSourcesField. */
  withoutRdpSources?: string[]
  rdpSourcesOpens?: boolean
  /** Realms of every tenant. */
  realms: CheckChoice[]
  /** Why there are no realms to choose from, null once they are read. */
  realmsMissing: 'loading' | 'error' | null
  onClose: () => void
  /** Resolves to the paired portal, or to an error code of the API. */
  onSubmit: (body: PortalBody) => Promise<PairResult>
}

/** The listener port a compose install publishes: the address assumed when the server does not say. */
const DEFAULT_BROKER_PORT = 8643

/** The `broker:` block of the portal's config.yaml (proxcenter-vdi internal/config), quoted like its example. */
export function portalBrokerYaml(p: { url: string; fingerprint: string; portalId: string }): string {
  return `broker:\n  url: "${p.url}"\n  fingerprint: "${p.fingerprint}"\n  portal_id: "${p.portalId}"\n`
}

/**
 * Pair a portal (roadmap#285): its name, its Ed25519 public key, the sources
 * it may call from and the realms it serves, one setting per line. Once paired, the dialog shows what
 * the portal's configuration needs, ready to paste.
 */
export default function PortalDialog({ open, broker, withoutRdpSources = [], rdpSourcesOpens = false, realms, realmsMissing, onClose, onSubmit }: Props) {
  const t = useTranslations('vdi')
  const [name, setName] = useState('')
  const [publicKey, setPublicKey] = useState('')
  const [cidrs, setCidrs] = useState('')
  const [rdpCidrs, setRdpCidrs] = useState('')
  const [realmIds, setRealmIds] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  /** Set at the first click, before the button shows as disabled. */
  const busy = useRef(false)
  const [paired, setPaired] = useState<VdiPortalRow | null>(null)

  useEffect(() => {
    if (!open) return
    setName('')
    setPublicKey('')
    setCidrs('')
    setRdpCidrs('')
    setRealmIds([])
    setError(null)
    setSaving(false)
    busy.current = false
    setPaired(null)
  }, [open])

  const sources = splitSources(cidrs)
  const problem = sourcesProblem(t, sources)
  const rdpSources = splitSources(rdpCidrs)
  const rdpProblem = sourcesProblem(t, rdpSources)
  const valid = name.trim() !== '' && publicKey.trim() !== '' && sources.length > 0 && !problem && !rdpProblem

  const submit = async () => {
    if (!valid || busy.current) return
    busy.current = true
    setSaving(true)
    const result = await onSubmit({ name: name.trim(), publicKey: publicKey.trim(), allowedCidrs: sources, rdpSources, realmIds })
    busy.current = false
    setSaving(false)
    if (result.ok) setPaired(result.portal)
    else setError((result as { code: string }).code)
  }

  if (paired) {
    const url = broker?.url ?? `https://${window.location.hostname}:${DEFAULT_BROKER_PORT}`
    const fingerprint = broker?.fingerprint ?? ''
    const yaml = portalBrokerYaml({ url, fingerprint, portalId: paired.id })
    const line = (label: string, value: string, testId: string, copyLabel?: string) => (
      <>
        <Typography variant='body2' sx={{ color: 'text.secondary' }}>{label}</Typography>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0 }}>
          <Typography variant='body2' sx={{ fontFamily: 'monospace', wordBreak: 'break-all' }} data-testid={testId}>{value}</Typography>
          {copyLabel && <CopyButton text={value} label={copyLabel} />}
        </Box>
      </>
    )

    return (
      <Dialog open={open} onClose={onClose} maxWidth='sm' fullWidth>
        <DialogTitle>{t('portals.pairedTitle')}</DialogTitle>
        <DialogContent sx={{ pt: '20px !important' }}>
          <Stack spacing={2.5}>
            <Typography variant='body2'>{t('portals.pairedIntro')}</Typography>
            <Box sx={{ display: 'grid', gridTemplateColumns: '160px 1fr', rowGap: 1, columnGap: 1, alignItems: 'center' }}>
              {line(t('portals.brokerUrl'), url, 'vdi-paired-url')}
              {line(t('portals.fingerprint'), fingerprint, 'vdi-paired-fingerprint')}
              {line(t('portals.portalId'), paired.id, 'vdi-paired-portal-id', t('portals.copyId'))}
            </Box>
            <Box>
              <Box sx={{ display: 'flex', alignItems: 'center', mb: 0.5 }}>
                <Typography variant='body2' sx={{ fontWeight: 600 }}>{t('portals.pairedYaml')}</Typography>
                <Box sx={{ ml: 'auto' }}><CopyButton text={yaml} label={t('portals.copyYaml')} /></Box>
              </Box>
              <Box
                component='pre' data-testid='vdi-paired-yaml'
                sx={{ m: 0, p: 1.5, borderRadius: 1, border: 1, borderColor: 'divider', bgcolor: 'action.hover', fontFamily: 'monospace', fontSize: '0.8125rem', whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}
              >
                {yaml}
              </Box>
            </Box>
            {!broker?.url && <Alert severity='warning'>{t('portals.pairedNoPort')}</Alert>}
            <Alert severity='info'>{t('portals.pairedDelay')}</Alert>
            <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('portals.pairedRealms')}</Typography>
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button variant='contained' onClick={onClose}>{t('portals.done')}</Button>
        </DialogActions>
      </Dialog>
    )
  }

  return (
    <Dialog open={open} onClose={onClose} maxWidth='sm' fullWidth>
      <DialogTitle>{t('portals.pairTitle')}</DialogTitle>
      <DialogContent sx={{ pt: '20px !important' }}>
        <Stack spacing={2.5}>
          {error && <Alert severity='error'>{error === 'name_taken' ? t('portals.nameTaken') : vdiErrorText(t, error)}</Alert>}
          <TextField size='small' label={t('portals.name')} value={name} onChange={e => setName(e.target.value)} slotProps={{ htmlInput: { maxLength: 64 } }} fullWidth />
          <TextField
            size='small' label={t('portals.publicKey')} helperText={t('portals.publicKeyHelp')} value={publicKey}
            onChange={e => setPublicKey(e.target.value)} multiline minRows={3} maxRows={6} fullWidth
            slotProps={{ htmlInput: { spellCheck: false, style: { fontFamily: 'monospace', fontSize: '0.8125rem' } } }}
          />
          <SourcesField value={cidrs} onChange={setCidrs} problem={problem} />
          <RdpSourcesField value={rdpCidrs} onChange={setRdpCidrs} problem={rdpProblem} without={withoutRdpSources} opens={rdpSourcesOpens} />
          <RealmChecks choices={realms} missing={realmsMissing} value={realmIds} onChange={setRealmIds} />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>{t('common.cancel')}</Button>
        <Button variant='contained' disabled={!valid || saving} onClick={submit}>{t('portals.pair')}</Button>
      </DialogActions>
    </Dialog>
  )
}
