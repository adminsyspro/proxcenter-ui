'use client'

/**
 * Secure notes of a guest (issue #1596), under its public notes.
 *
 * Everything sensitive happens here, in the browser: the passphrase is
 * turned into a key (lib/secureNotes/crypto.ts), the block read from the
 * guest's description is decrypted and rendered, and an edit is sealed
 * before it leaves. The server sees the block and, per tenant, the salt, the
 * iteration count and a proof hash; never the passphrase nor the text.
 *
 * A passphrase change rewrites no note: the browser wraps the earlier keys
 * with the new one and the server keeps them, so unlocking with the current
 * passphrase opens every note, and a note opened through an earlier key
 * moves to the current one when it is saved.
 *
 * Rendered only for a session holding vm.notes.secure (the notes route says
 * so through secureAllowed).
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslations } from 'next-intl'
import DOMPurify from 'dompurify'
import {
  Alert, Box, Button, Card, CardContent, CircularProgress, Dialog, DialogActions, DialogContent,
  DialogTitle, IconButton, ListItemIcon, ListItemText, Menu, MenuItem, Stack, TextField, Tooltip, Typography,
} from '@mui/material'

import { downloadJson } from '@/lib/export/download'
import { parseSecureBlock, recoveryKit, type PreviousKey } from '@/lib/secureNotes/block'
import {
  DEFAULT_ITERATIONS, MIN_PASSPHRASE_LENGTH, SecureNoteError, changePassphrase, deriveSecureKey, generateSalt,
  openSecureNote, passphraseProblem, sealSecureNote, unwrapPreviousKeys, type SecureKey,
} from '@/lib/secureNotes/crypto'
import { forgetKeys, keyFor, onKeysForgotten, rememberKey, sealingKeyFor } from '@/lib/secureNotes/session'

import { markdownSx, parseMarkdown } from '../helpers'
import { contextMenuPaperSx } from './contextMenuParts'

interface KeyInfo {
  configured: boolean
  salt?: string
  iterations?: number
  proofHash?: string
  /** The keys in use before each passphrase change, wrapped with the current one. */
  previousKeys?: PreviousKey[]
  canReset: boolean
}

/** A configured tenant's key: what checks a passphrase and opens the earlier keys. */
type ConfiguredKey = KeyInfo & { salt: string; iterations: number; proofHash: string }

function isConfigured(info: KeyInfo | null): info is ConfiguredKey {
  return !!info?.configured && !!info.salt && !!info.iterations && !!info.proofHash
}

/** The tenant key and the earlier keys it wraps, kept for this tab. */
async function rememberTenantKeys(k: SecureKey, previous: PreviousKey[] | undefined): Promise<void> {
  rememberKey(k)
  for (const earlier of await unwrapPreviousKeys(k, previous ?? [])) rememberKey(earlier)
}

interface Props {
  /** connId:type:node:vmid */
  vmKey: string
  /** The block on the guest, or null when it has none. */
  secret: string | null
  /** vm.config: editing writes the guest's description. */
  canEdit: boolean
  /** Reloads the notes after a write (or a conflict). */
  onSaved: () => void
}

/**
 * Stricter than the public notes: no image and no inline style, the two ways
 * a crafted note could send what it shows to another host.
 */
const SECURE_SANITIZE = {
  ALLOWED_TAGS: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'br', 'b', 'i', 'u', 'strong', 'em', 'a', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'th', 'td', 'hr', 'pre', 'code', 'blockquote', 'span', 'div', 'sup', 'sub', 'dl', 'dt', 'dd'],
  ALLOWED_ATTR: ['href', 'title', 'class', 'target', 'colspan', 'rowspan'],
  ADD_ATTR: ['target'],
}

/** The tenant's key, as the browser needs it to check a passphrase. */
async function fetchKeyInfo(): Promise<KeyInfo> {
  const res = await fetch('/api/v1/secure-notes/key', { cache: 'no-store' })
  const json = await res.json().catch(() => ({}))
  return json?.data ?? { configured: false, canReset: false }
}

type View =
  | { kind: 'loading' }
  | { kind: 'not-configured' }
  | { kind: 'locked' }
  | { kind: 'other-key' }
  | { kind: 'tampered' }
  | { kind: 'open'; text: string; foreign: boolean }

export default function SecureNotesPanel({ vmKey, secret, canEdit, onSaved }: Props) {
  const t = useTranslations()
  const [keyInfo, setKeyInfo] = useState<KeyInfo | null>(null)
  const [keysVersion, setKeysVersion] = useState(0)
  const [view, setView] = useState<View>({ kind: 'loading' })
  const [passphrase, setPassphrase] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const [setupOpen, setSetupOpen] = useState(false)
  const [resetOpen, setResetOpen] = useState(false)
  const [changeOpen, setChangeOpen] = useState(false)
  const [menuAnchor, setMenuAnchor] = useState<HTMLElement | null>(null)

  const block = useMemo(() => (secret ? parseSecureBlock(secret) : null), [secret])
  const tenantFingerprint = keyInfo?.proofHash?.slice(0, 16) ?? null

  const loadKeyInfo = useCallback(async () => { setKeyInfo(await fetchKeyInfo()) }, [])

  useEffect(() => {
    let cancelled = false
    void fetchKeyInfo().then(info => { if (!cancelled) setKeyInfo(info) })
    return () => { cancelled = true }
  }, [])
  useEffect(() => onKeysForgotten(() => setKeysVersion(v => v + 1)), [])

  // Work out what to show from the key info, the block and the keys unlocked in this tab.
  useEffect(() => {
    if (!keyInfo) return
    let cancelled = false
    const show = (v: View) => { if (!cancelled) setView(v) }
    void (async () => {
      if (!block) {
        if (!keyInfo.configured) return show({ kind: 'not-configured' })
        return show(tenantFingerprint && keyFor(tenantFingerprint) ? { kind: 'open', text: '', foreign: false } : { kind: 'locked' })
      }
      const k = keyFor(block.fingerprint)
      if (!k) {
        // The tenant passphrase opens its own notes and those of the keys it replaced.
        const ofTenant = block.fingerprint === tenantFingerprint ||
          !!keyInfo.previousKeys?.some(p => p.fingerprint === block.fingerprint)
        const tenantUnlocked = !!tenantFingerprint && !!keyFor(tenantFingerprint)
        return show(ofTenant && !tenantUnlocked ? { kind: 'locked' } : { kind: 'other-key' })
      }
      try {
        show({ kind: 'open', text: await openSecureNote(secret as string, k), foreign: block.fingerprint !== tenantFingerprint })
      } catch {
        show({ kind: 'tampered' })
      }
    })()
    return () => { cancelled = true }
  }, [keyInfo, block, secret, tenantFingerprint, keysVersion])

  /**
   * The tenant passphrase, checked against the proof hash the server keeps
   * now: read again, since it may have been changed since this panel loaded.
   */
  const unlockTenant = async () => {
    const info = await fetchKeyInfo()
    setKeyInfo(info)
    if (!isConfigured(info)) return
    const k = await deriveSecureKey(passphrase, info.salt, info.iterations)
    if (k.proofHash !== info.proofHash) throw new SecureNoteError('other-key')
    await rememberTenantKeys(k, info.previousKeys)
  }

  /** The passphrase of a block sealed under another key: its header carries salt and iterations. */
  const unlockBlock = async () => {
    if (!block) return
    const k = await deriveSecureKey(passphrase, block.salt, block.iterations)
    if (k.fingerprint !== block.fingerprint) throw new SecureNoteError('other-key')
    rememberKey(k)
  }

  const runUnlock = async (fn: () => Promise<void>, wrong = t('inventory.secureNotes.wrongPassphrase')) => {
    setBusy(true)
    setError(null)
    try {
      await fn()
      setPassphrase('')
      setKeysVersion(v => v + 1)
    } catch {
      setError(wrong)
    } finally {
      setBusy(false)
    }
  }

  const save = async () => {
    const k = tenantFingerprint ? sealingKeyFor(tenantFingerprint) : null
    if (!k) return
    setBusy(true)
    setError(null)
    try {
      const text = draft.trim() ? draft : ''
      const sealed = text ? await sealSecureNote(text, k) : null
      const res = await fetch(`/api/v1/guests/${encodeURIComponent(vmKey)}/notes`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ secret: sealed }),
      })
      const json = await res.json().catch(() => ({}))
      if (res.status === 409 && json?.error === 'key_changed') {
        // Sealed with a key the tenant replaced meanwhile: ask for the passphrase again, the draft kept.
        forgetKeys()
        await loadKeyInfo()
        setError(t('inventory.secureNotes.keyChanged'))
        return
      }
      if (res.status === 409) {
        setError(t('inventory.secureNotes.conflict'))
        onSaved()
        return
      }
      if (!res.ok) {
        setError(json?.error === 'too_long'
          ? t('inventory.secureNotes.tooLong', { max: json.max })
          : t('inventory.secureNotes.saveError'))
        return
      }
      setEditing(false)
      onSaved()
    } catch {
      setError(t('inventory.secureNotes.saveError'))
    } finally {
      setBusy(false)
    }
  }

  const reset = async () => {
    setBusy(true)
    try {
      await fetch('/api/v1/secure-notes/key', { method: 'DELETE' })
      setResetOpen(false)
      setEditing(false)
      forgetKeys()
      await loadKeyInfo()
    } finally {
      setBusy(false)
    }
  }

  const downloadKit = async () => {
    const info = await fetchKeyInfo()
    if (isConfigured(info)) {
      downloadJson(recoveryKit({ ...info, previousKeys: info.previousKeys ?? [] }), 'proxcenter-secure-notes-recovery-kit.json')
    }
  }

  const tenantUnlocked = !!tenantFingerprint && !!sealingKeyFor(tenantFingerprint)
  const canWrite = canEdit && tenantUnlocked && view.kind === 'open'
  const hasKit = !!keyInfo?.previousKeys?.length
  const menuItems = [
    keyInfo?.canReset && { key: 'change', icon: 'ri-key-2-line', label: t('inventory.secureNotes.change'), run: () => setChangeOpen(true) },
    hasKit && {
      key: 'kit', icon: 'ri-download-2-line', label: t('inventory.secureNotes.downloadKit'),
      hint: t('inventory.secureNotes.downloadKitHint'), run: () => void downloadKit(),
    },
    keyInfo?.canReset && { key: 'reset', icon: 'ri-restart-line', label: t('inventory.secureNotes.reset'), run: () => setResetOpen(true) },
  ].filter(Boolean) as { key: string; icon: string; label: string; hint?: string; run: () => void }[]

  // The button stretches to the field's own height (no fixed size), and the
  // error sits under the row so it never makes the field taller than the button.
  // The prompt is centred in the card, like every state that only asks for an action.
  const passphraseField = (label: string, onSubmit: () => void) => (
    <Box sx={{ mt: 1.5, mx: 'auto', maxWidth: 520 }}>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'stretch' }}>
        <TextField
          size="small"
          type="password"
          label={t('inventory.secureNotes.passphrase')}
          autoComplete="off"
          value={passphrase}
          onChange={e => setPassphrase(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && passphrase) onSubmit() }}
          error={!!error}
          fullWidth
        />
        <Button variant="outlined" onClick={onSubmit} disabled={busy || !passphrase} sx={{ flexShrink: 0 }}>
          {busy ? <CircularProgress size={16} /> : label}
        </Button>
      </Stack>
      {error && (
        <Typography variant="caption" sx={{ display: 'block', mt: 0.5, color: 'error.main', textAlign: 'center' }}>{error}</Typography>
      )}
    </Box>
  )

  return (
    <Card variant="outlined" sx={{ borderRadius: 2, mt: 2 }}>
      <CardContent>
        <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 1 }}>
          <Typography variant="h6" sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className="ri-lock-2-line" style={{ fontSize: 20 }} />
            {t('inventory.secureNotes.title')}
            <Tooltip title={t('inventory.secureNotes.howItWorks')} placement="right">
              <Box
                component="span"
                tabIndex={0}
                aria-label={t('inventory.secureNotes.howItWorks')}
                sx={{ display: 'inline-flex', opacity: 0.6, cursor: 'help' }}
              >
                <i className="ri-information-line" style={{ fontSize: 16 }} />
              </Box>
            </Tooltip>
          </Typography>
          <Stack direction="row" spacing={0.5} sx={{ alignItems: 'center' }}>
            {canWrite && !editing && (
              <Button
                size="small"
                variant="outlined"
                startIcon={<i className="ri-edit-line" />}
                onClick={() => { setDraft(view.kind === 'open' ? view.text : ''); setError(null); setEditing(true) }}
              >
                {t('common.edit')}
              </Button>
            )}
            {view.kind === 'open' && !editing && (
              <Tooltip title={t('inventory.secureNotes.lock')}>
                <IconButton size="small" aria-label={t('inventory.secureNotes.lock')} onClick={() => forgetKeys()}>
                  <i className="ri-lock-line" style={{ fontSize: 18 }} />
                </IconButton>
              </Tooltip>
            )}
            {keyInfo?.configured && menuItems.length > 0 && !editing && (
              <Tooltip title={t('inventory.secureNotes.manage')}>
                <IconButton size="small" aria-label={t('inventory.secureNotes.manage')} onClick={e => setMenuAnchor(e.currentTarget)}>
                  <i className="ri-key-2-line" style={{ fontSize: 18 }} />
                </IconButton>
              </Tooltip>
            )}
            <Menu
              anchorEl={menuAnchor}
              open={!!menuAnchor}
              onClose={() => setMenuAnchor(null)}
              anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
              transformOrigin={{ vertical: 'top', horizontal: 'right' }}
              slotProps={{ paper: { sx: contextMenuPaperSx } }}
            >
              {menuItems.map(item => (
                <MenuItem key={item.key} onClick={() => { setMenuAnchor(null); item.run() }}>
                  <ListItemIcon><i className={item.icon} style={{ fontSize: 18 }} /></ListItemIcon>
                  <ListItemText primary={item.label} secondary={item.hint} />
                </MenuItem>
              ))}
            </Menu>
          </Stack>
        </Box>

        {view.kind === 'loading' && (
          <Box sx={{ display: 'flex', justifyContent: 'center', alignItems: 'center', py: 3 }}>
            <CircularProgress size={24} />
          </Box>
        )}

        {/* A tenant without a passphrase can set one up from any guest, also from one
            that holds a block sealed elsewhere (another tenant, before a reset). */}
        {keyInfo && !keyInfo.configured && view.kind !== 'loading' && (
          <Stack direction="row" spacing={2} sx={{ alignItems: 'center', justifyContent: 'center', mb: view.kind === 'not-configured' ? 0 : 1.5 }}>
            <Typography variant="body2" sx={{ opacity: 0.7 }}>{t('inventory.secureNotes.notConfigured')}</Typography>
            <Button size="small" variant="outlined" onClick={() => setSetupOpen(true)}>{t('inventory.secureNotes.setUp')}</Button>
          </Stack>
        )}

        {view.kind === 'locked' && passphraseField(t('inventory.secureNotes.unlock'), () => void runUnlock(unlockTenant))}

        {view.kind === 'other-key' && (
          <>
            <Typography variant="body2" sx={{ opacity: 0.7, textAlign: 'center' }}>{t('inventory.secureNotes.otherKey')}</Typography>
            {passphraseField(
              t('inventory.secureNotes.openWithItsPassphrase'),
              () => void runUnlock(unlockBlock, t('inventory.secureNotes.otherKeyWrong')),
            )}
          </>
        )}

        {view.kind === 'tampered' && (
          <Alert severity="warning" variant="outlined">{t('inventory.secureNotes.tampered')}</Alert>
        )}

        {view.kind === 'open' && editing && (
          <Box>
            <TextField
              fullWidth
              multiline
              minRows={6}
              maxRows={20}
              value={draft}
              onChange={e => setDraft(e.target.value)}
              placeholder={t('inventory.secureNotes.placeholder')}
              sx={{ mb: 1 }}
            />
            {error && <Alert severity="warning" sx={{ mb: 1 }}>{error}</Alert>}
            <Stack direction="row" spacing={1} sx={{ justifyContent: 'flex-end' }}>
              <Button variant="outlined" onClick={() => { setEditing(false); setError(null) }} disabled={busy}>
                {t('common.cancel')}
              </Button>
              <Button variant="contained" onClick={() => void save()} disabled={busy}
                startIcon={busy ? <CircularProgress size={16} /> : <i className="ri-save-line" />}>
                {busy ? t('common.saving') : t('common.save')}
              </Button>
            </Stack>
          </Box>
        )}

        {view.kind === 'open' && !editing && (
          <>
            {error && <Alert severity="warning" sx={{ mb: 1 }}>{error}</Alert>}
            {view.foreign && keyInfo?.configured && (
              <Typography variant="caption" sx={{ display: 'block', opacity: 0.7, mb: 1 }}>
                {t('inventory.secureNotes.reencryptHint')}
              </Typography>
            )}
            <Box sx={{ p: 2, bgcolor: 'action.hover', borderRadius: 1 }}>
              {view.text ? (
                <Box
                  sx={{ lineHeight: 1.8, fontSize: '0.875rem', ...markdownSx }}
                  dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(parseMarkdown(view.text), SECURE_SANITIZE) }}
                />
              ) : (
                <Typography variant="body2" sx={{ opacity: 0.5, fontStyle: 'italic' }}>{t('inventory.secureNotes.empty')}</Typography>
              )}
            </Box>
            {/* Opened with its own passphrase while the tenant is locked: unlocking allows the edit. */}
            {canEdit && keyInfo?.configured && !tenantUnlocked &&
              passphraseField(t('inventory.secureNotes.unlock'), () => void runUnlock(unlockTenant))}
          </>
        )}
      </CardContent>

      <SetupDialog
        open={setupOpen}
        onClose={() => setSetupOpen(false)}
        onDone={async () => { setSetupOpen(false); await loadKeyInfo() }}
      />

      <ChangeDialog
        open={changeOpen}
        onClose={() => setChangeOpen(false)}
        onDone={async () => { setChangeOpen(false); await loadKeyInfo(); setKeysVersion(v => v + 1) }}
      />

      <Dialog open={resetOpen} onClose={() => setResetOpen(false)} maxWidth="xs" fullWidth>
        <DialogTitle>{t('inventory.secureNotes.resetTitle')}</DialogTitle>
        <DialogContent>
          <Stack spacing={1}>
            <Typography variant="body2">{t('inventory.secureNotes.resetBody')}</Typography>
            <Typography variant="body2">{t('inventory.secureNotes.resetBodyLost')}</Typography>
            <Typography variant="body2">{t('inventory.secureNotes.resetBodyChange')}</Typography>
          </Stack>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setResetOpen(false)} disabled={busy}>{t('common.cancel')}</Button>
          <Button color="error" variant="contained" onClick={() => void reset()} disabled={busy}>
            {t('inventory.secureNotes.resetConfirm')}
          </Button>
        </DialogActions>
      </Dialog>
    </Card>
  )
}

function SetupDialog({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => Promise<void> }) {
  const t = useTranslations()
  const [first, setFirst] = useState('')
  const [second, setSecond] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const close = () => { setFirst(''); setSecond(''); setError(null); onClose() }

  const submit = async () => {
    if (passphraseProblem(first)) return setError(t('inventory.secureNotes.passphraseTooShort', { min: MIN_PASSPHRASE_LENGTH }))
    if (first !== second) return setError(t('inventory.secureNotes.passphraseMismatch'))
    setBusy(true)
    setError(null)
    try {
      const k = await deriveSecureKey(first, generateSalt(), DEFAULT_ITERATIONS)
      const res = await fetch('/api/v1/secure-notes/key', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ salt: k.salt, iterations: k.iterations, proofHash: k.proofHash }),
      })
      if (res.status === 409) {
        setError(t('inventory.secureNotes.keyExists'))
        await onDone()
        return
      }
      if (!res.ok) throw new Error(String(res.status))
      rememberKey(k)
      setFirst('')
      setSecond('')
      await onDone()
    } catch {
      setError(t('inventory.secureNotes.saveError'))
    } finally {
      setBusy(false)
    }
  }

  return (
    <Dialog open={open} onClose={close} maxWidth="sm" fullWidth>
      <DialogTitle>{t('inventory.secureNotes.setupTitle')}</DialogTitle>
      <DialogContent>
        <Typography variant="body2" sx={{ mb: 1.5 }}>{t('inventory.secureNotes.setupIntro')}</Typography>
        <Alert severity="warning" variant="outlined" sx={{ mb: 2 }}>{t('inventory.secureNotes.setupWarning')}</Alert>
        <Stack spacing={2}>
          <TextField size="small" type="password" autoComplete="new-password" label={t('inventory.secureNotes.passphrase')}
            value={first} onChange={e => setFirst(e.target.value)} fullWidth />
          <TextField size="small" type="password" autoComplete="new-password" label={t('inventory.secureNotes.passphraseConfirm')}
            value={second} onChange={e => setSecond(e.target.value)} fullWidth
            error={!!error} helperText={error ?? ' '} />
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={close} disabled={busy}>{t('common.cancel')}</Button>
        <Button variant="contained" onClick={() => void submit()} disabled={busy || !first}>
          {busy ? <CircularProgress size={16} /> : t('inventory.secureNotes.create')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}

type ChangeError = { field: 'current' | 'next' | 'confirm'; text: string }

/**
 * A new passphrase, given the current one. The browser derives both keys,
 * wraps the earlier ones with the new one and sends that: no note is
 * rewritten, and neither passphrase leaves this dialog.
 */
function ChangeDialog({ open, onClose, onDone }: { open: boolean; onClose: () => void; onDone: () => Promise<void> }) {
  const t = useTranslations()
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState<ChangeError | null>(null)
  const [busy, setBusy] = useState(false)

  const clear = () => { setCurrent(''); setNext(''); setConfirm(''); setError(null) }
  const close = () => { clear(); onClose() }

  const submit = async () => {
    if (passphraseProblem(next)) {
      return setError({ field: 'next', text: t('inventory.secureNotes.passphraseTooShort', { min: MIN_PASSPHRASE_LENGTH }) })
    }
    if (next !== confirm) return setError({ field: 'confirm', text: t('inventory.secureNotes.passphraseMismatch') })
    setBusy(true)
    setError(null)
    try {
      const info = await fetchKeyInfo()
      if (!isConfigured(info)) throw new Error('no key')
      const change = await changePassphrase(info, info.previousKeys ?? [], current, next)
      const res = await fetch('/api/v1/secure-notes/key', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          salt: change.key.salt,
          iterations: change.key.iterations,
          proofHash: change.key.proofHash,
          proofSecret: change.proofSecret,
          previousKeys: change.previousKeys,
        }),
      })
      if (res.status === 409) return setError({ field: 'current', text: t('inventory.secureNotes.keyChanged') })
      if (!res.ok) throw new Error(String(res.status))
      forgetKeys()
      await rememberTenantKeys(change.key, change.previousKeys)
      clear()
      await onDone()
    } catch (e) {
      setError(e instanceof SecureNoteError
        ? { field: 'current', text: t('inventory.secureNotes.wrongPassphrase') }
        : { field: 'confirm', text: t('inventory.secureNotes.saveError') })
    } finally {
      setBusy(false)
    }
  }

  const field = (name: ChangeError['field'], label: string, value: string, set: (v: string) => void, autoComplete: string) => (
    <TextField size="small" type="password" autoComplete={autoComplete} label={label} fullWidth
      value={value} onChange={e => set(e.target.value)}
      error={error?.field === name} helperText={error?.field === name ? error.text : undefined} />
  )

  return (
    <Dialog open={open} onClose={close} maxWidth="sm" fullWidth>
      <DialogTitle>{t('inventory.secureNotes.changeTitle')}</DialogTitle>
      <DialogContent>
        <Stack spacing={1} sx={{ mb: 2 }}>
          <Typography variant="body2">{t('inventory.secureNotes.changeIntro')}</Typography>
          <Typography variant="body2">{t('inventory.secureNotes.changeIntroAfter')}</Typography>
        </Stack>
        <Stack spacing={2}>
          {field('current', t('inventory.secureNotes.currentPassphrase'), current, setCurrent, 'off')}
          {field('next', t('inventory.secureNotes.newPassphrase'), next, setNext, 'new-password')}
          {field('confirm', t('inventory.secureNotes.passphraseConfirm'), confirm, setConfirm, 'new-password')}
        </Stack>
      </DialogContent>
      <DialogActions>
        <Button onClick={close} disabled={busy}>{t('common.cancel')}</Button>
        <Button variant="contained" onClick={() => void submit()} disabled={busy || !current || !next}>
          {busy ? <CircularProgress size={16} /> : t('inventory.secureNotes.changeConfirm')}
        </Button>
      </DialogActions>
    </Dialog>
  )
}
