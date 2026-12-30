'use client'
import { useCallback, useEffect, useState } from 'react'
import { Alert, Box, Button, Chip, Dialog, DialogActions, DialogContent, DialogTitle, IconButton, Tooltip, Typography } from '@mui/material'
import { useTranslations } from 'next-intl'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { BRICKS, type BrickId } from '@/lib/k8s/infra/bricks'
import { Panel } from '../overview/Panel'
import { CommandsBlock } from '@/components/k8s/CommandsBlock'
import { InstallBrickDialog } from './InstallBrickDialog'

/** A brick's action: an icon, its tooltip naming it, the brick in its accessible name. */
function ActionIcon({ label, brickName, icon, danger, disabled, onClick }: {
  label: string; brickName: string; icon: string; danger?: boolean; disabled?: boolean; onClick: () => void
}) {
  return (
    <Tooltip title={label}>
      <span>
        <IconButton
          size="small" aria-label={`${label} ${brickName}`} disabled={disabled} onClick={onClick}
          sx={{ color: 'text.secondary', '&:hover': { color: danger ? 'error.main' : 'primary.main' } }}
        >
          <i className={icon} style={{ fontSize: 18 }} />
        </IconButton>
      </span>
    </Tooltip>
  )
}

type Presence = 'absent' | 'proxcenter' | 'foreign'
interface BrickRow { brick: BrickId; status: string; version: string | null; error: string | null; options: Record<string, unknown> }
interface Volume { pv: string; namespace: string; claim: string; size: string; storage: string; volume: string }
interface Info {
  bricks: BrickRow[]
  detection: { csi: Presence; metallb: Presence; kyverno?: Presence; gatekeeper?: boolean; defaultClass: string | null; serviceLb?: boolean; otherLb?: string | null } | null
  detectionError?: string
  identity: { managed: boolean; pveUser: string } | null
  eligibility: { vdcTenant: boolean; connectionId: string | null; unlinked: string[]; severalConnections: boolean }
  versions: Partial<Record<BrickId, string>>
  drift: { acl: boolean; labels?: boolean } | null
  subnetHint: string | null
}

const ICON: Record<BrickId, string> = { csi: 'ri-hard-drive-3-line', metallb: 'ri-route-line', kyverno: 'ri-shield-keyhole-line' }
const KNOWN_ERRORS = new Set(['gatekeeper', 'connection_manage_required', 'pve_error', 'invalid_storage', 'uninstall_failed', 'vdc_tenant', 'present_foreign', 'namespace_in_project', 'nodes_unlinked', 'no_nodes', 'several_connections', 'no_storages', 'pve_rights', 'servicelb', 'other_lb', 'invalid_range', 'range_conflict', 'outside_vdc', 'unreachable', 'orchestrator_unavailable', 'release_busy', 'helm_busy', 'operation_lost'])
const POLL_MS = 5000

/** Why MetalLB cannot go in: the cluster already balances its loads (k3s's ServiceLB, another balancer). */
function lbBlocker(detection: Info['detection']): { code: 'servicelb' | 'other_lb'; lb: string } | null {
  if (detection?.serviceLb) return { code: 'servicelb', lb: '' }
  if (detection?.otherLb) return { code: 'other_lb', lb: detection.otherLb }
  return null
}

/** The state a brick shows: its record, or what the cluster holds without one. */
function statusOf(row: BrickRow | undefined, presence: Presence | undefined): string {
  if (presence === 'foreign' && (!row || row.status === 'pending')) return 'foreign'
  return row?.status ?? 'absent'
}

/**
 * The cluster's infrastructure bricks (Proxmox CSI, MetalLB, Kyverno): their state,
 * what the cluster already holds, the limits of the CSI token, and the
 * actions a manager may take. Polls while an install runs.
 */
export function InfraCard({ clusterId, canManage = false }: { clusterId: string; canManage?: boolean }) {
  const t = useTranslations('kubernetes.infra')
  const base = `/api/v1/k8s/clusters/${encodeURIComponent(clusterId)}/infra`
  const [info, setInfo] = useState<Info | null>(null)
  const [tick, setTick] = useState(0)
  const [installing, setInstalling] = useState<BrickId | null>(null)
  const [removing, setRemoving] = useState<BrickId | null>(null)
  const [removal, setRemoval] = useState<{ volumes?: Volume[]; leftovers?: { items: string[]; commands: string[] }; error?: string } | null>(null)
  const [busy, setBusy] = useState(false)
  const [synced, setSynced] = useState(false)
  const [syncResult, setSyncResult] = useState<{ commands?: string[]; unresolved?: string[] } | null>(null)
  const reload = useCallback(() => setTick(n => n + 1), [])

  useEffect(() => {
    const ac = new AbortController()
    fetch(base, { signal: ac.signal })
      .then(r => (r.ok ? r.json() : null))
      .then((body: Info | null) => { if (body) setInfo(body) })
      .catch(() => undefined)
    return () => ac.abort()
  }, [base, tick])

  // An install runs in the orchestrator: read again until it settles.
  const running = !!info?.bricks.some(b => b.status === 'installing' || b.status === 'uninstalling')
  useEffect(() => {
    if (!running) return
    const timer = setTimeout(reload, POLL_MS)
    return () => clearTimeout(timer)
  }, [running, info, reload])

  async function sync() {
    setBusy(true)
    try {
      const res = await fetch(`${base}/sync`, { method: 'POST' })
      const body = await res.json().catch(() => ({}))
      // A token pasted by hand, or rights Proxmox refused: the commands that finish the job are shown.
      const commands: string[] = Array.isArray(body?.acl?.commands) ? body.acl.commands : []
      const unresolved: string[] = Array.isArray(body?.unresolved) ? body.unresolved : []
      setSyncResult(commands.length || unresolved.length ? { ...(commands.length ? { commands } : {}), ...(unresolved.length ? { unresolved } : {}) } : null)
      setSynced(res.ok && commands.length === 0)
      reload()
    } finally {
      setBusy(false)
    }
  }

  async function uninstall(brick: BrickId) {
    setBusy(true)
    try {
      const res = await fetch(`${base}?brick=${brick}`, { method: 'DELETE' })
      const body = await res.json().catch(() => ({}))
      if (res.status === 409 && Array.isArray(body?.volumes)) setRemoval({ volumes: body.volumes })
      else if (!res.ok) setRemoval({ error: typeof body?.error === 'string' ? body.error : 'generic' })
      else if (body?.leftovers?.items?.length) setRemoval({ leftovers: body.leftovers })
      // Done, or still running in the orchestrator (the card follows it): the window closes.
      else setRemoving(null)
      reload()
    } finally {
      setBusy(false)
    }
  }

  if (!info) return null
  const nameOf = (b: BrickId) => t(`brick.${b}`)

  return (
    <Panel title={t('title')}>
      {info.detectionError && <Typography variant="body2" sx={{ color: 'text.secondary' }}>{t('unreachable')}</Typography>}
      {BRICKS.map(brick => {
        const row = info.bricks.find(b => b.brick === brick)
        const status = statusOf(row, info.detection?.[brick])
        const vdcBlocked = brick === 'csi' && info.eligibility.vdcTenant
        const newer = row?.version && info.versions[brick] && info.versions[brick] !== row.version ? info.versions[brick] : null
        const lbBlocked = brick === 'metallb' && (status === 'absent' || status === 'pending') ? lbBlocker(info.detection) : null
        // Gatekeeper already judges the requests: a second admission controller is not offered next to it.
        const gatekeeperBlocked = brick === 'kyverno' && !!info.detection?.gatekeeper && status === 'absent'
        const manage = canManage && !vdcBlocked && !lbBlocked && !gatekeeperBlocked && status !== 'foreign'
        return (
          <Box key={brick} sx={{ display: 'flex', alignItems: 'flex-start', gap: 1.5, py: 1, borderTop: '1px solid', borderColor: 'divider', '&:first-of-type': { borderTop: 'none' } }}>
            <Box component="i" className={ICON[brick]} sx={{ fontSize: 20, color: 'text.secondary', mt: 0.25 }} />
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
                <Typography variant="body2" sx={{ fontWeight: 600 }}>{nameOf(brick)}</Typography>
                <Chip size="small" variant="outlined" label={t(`status.${status}`)} color={status === 'failed' ? 'error' : 'default'} />
                {(status === 'installing' || status === 'uninstalling') && <K8sSpinner size={14} />}
                {row?.version && <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('version', { version: row.version })}</Typography>}
                {newer && <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('newer', { version: newer })}</Typography>}
              </Box>
              <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block' }}>{t(`desc.${brick}`)}</Typography>
              {row?.status === 'failed' && row.error && (
                <Typography variant="caption" sx={{ color: 'error.main', display: 'block' }}>
                  {t(`error.${KNOWN_ERRORS.has(row.error) ? row.error : 'generic'}`, { missing: '', nodes: info.eligibility.unlinked.join(', '), lb: '', address: '', detail: '', storages: '' })}
                </Typography>
              )}
              {lbBlocked && (
                <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block' }}>
                  {t(`error.${lbBlocked.code}`, { missing: '', nodes: '', lb: lbBlocked.lb, address: '', detail: '', storages: '' })}
                </Typography>
              )}
              {brick === 'kyverno' && info.detection?.gatekeeper && (
                <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block' }}>{t('gatekeeper')}</Typography>
              )}
              {brick === 'kyverno' && status === 'foreign' && (
                <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block' }}>{t('kyvernoForeign')}</Typography>
              )}
              {brick === 'csi' && (vdcBlocked ? (
                <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block' }}>{t('vdcCsi')}</Typography>
              ) : (
                <>
                  <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block' }}>{t('load')} {t('tokenLimit')}</Typography>
                  {info.eligibility.unlinked.length > 0 && <Typography variant="caption" sx={{ color: 'warning.main', display: 'block' }}>{t('unlinked', { nodes: info.eligibility.unlinked.join(', ') })}</Typography>}
                  {info.eligibility.severalConnections && <Typography variant="caption" sx={{ color: 'warning.main', display: 'block' }}>{t('severalConnections')}</Typography>}
                  {info.identity && !info.identity.managed && <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block' }}>{t('manual', { user: info.identity.pveUser })}</Typography>}
                  {info.drift?.acl && <Typography variant="caption" sx={{ color: 'warning.main', display: 'block' }}>{t('drift')}</Typography>}
                  {info.drift?.labels && <Typography variant="caption" sx={{ color: 'warning.main', display: 'block' }}>{t('driftLabels')}</Typography>}
                  {synced && !info.drift?.acl && !info.drift?.labels && <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block' }}>{t('synced')}</Typography>}
                  {syncResult?.unresolved && <Typography variant="caption" sx={{ color: 'warning.main', display: 'block' }}>{t('syncUnresolved', { nodes: syncResult.unresolved.join(', ') })}</Typography>}
                  {syncResult?.commands && (
                    <Box sx={{ mt: 1 }}>
                      <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', mb: 0.5 }}>{t('syncCommands')}</Typography>
                      <CommandsBlock commands={syncResult.commands} />
                    </Box>
                  )}
                </>
              ))}
            </Box>
            {manage && (
              <Box sx={{ display: 'flex', gap: 0.25, flexShrink: 0, alignItems: 'center' }}>
                {brick === 'csi' && (info.drift?.acl || info.drift?.labels) && (
                  <ActionIcon label={t('action.sync')} brickName={nameOf(brick)} icon="ri-key-2-line" disabled={busy} onClick={sync} />
                )}
                {(status === 'absent' || status === 'pending' || status === 'failed') && (
                  <ActionIcon
                    label={t(status === 'failed' ? 'action.retry' : 'action.install')} brickName={nameOf(brick)}
                    icon={status === 'failed' ? 'ri-restart-line' : 'ri-download-2-line'} onClick={() => setInstalling(brick)}
                  />
                )}
                {status === 'installed' && newer && (
                  <ActionIcon label={t('action.upgrade')} brickName={nameOf(brick)} icon="ri-arrow-up-circle-line" onClick={() => setInstalling(brick)} />
                )}
                {(status === 'installed' || status === 'failed') && (
                  <ActionIcon label={t('action.uninstall')} brickName={nameOf(brick)} icon="ri-delete-bin-line" danger onClick={() => { setRemoval(null); setRemoving(brick) }} />
                )}
              </Box>
            )}
          </Box>
        )
      })}

      {installing && (
        <InstallBrickDialog
          open
          brick={installing}
          clusterId={clusterId}
          connectionId={info.eligibility.connectionId}
          defaultClass={info.detection?.defaultClass ?? null}
          subnetHint={(info.bricks.find(b => b.brick === 'metallb')?.options?.cidr as string | undefined) ?? info.subnetHint}
          initialStorages={(info.bricks.find(b => b.brick === 'csi')?.options?.storages as string[] | undefined) ?? []}
          initialGateway={(info.bricks.find(b => b.brick === 'metallb')?.options?.gateway as string | undefined) ?? ''}
          initialKyverno={info.bricks.find(b => b.brick === 'kyverno')?.options}
          onClose={() => setInstalling(null)}
          onDone={reload}
        />
      )}

      {removing && (
        <Dialog open onClose={busy ? undefined : () => setRemoving(null)} maxWidth="sm" fullWidth>
          <DialogTitle>{t('uninstall.title', { brick: nameOf(removing) })}</DialogTitle>
          <DialogContent sx={{ pt: '20px !important', display: 'flex', flexDirection: 'column', gap: 1.5 }}>
            <Typography variant="body2">{t(`uninstall.${removing}`)}</Typography>
            {removal?.volumes && (
              <>
                <Alert severity="warning">{t('uninstall.volumes')}</Alert>
                {removal.volumes.map(v => (
                  <Typography key={v.pv} variant="body2" sx={{ display: 'flex', gap: 1 }}>
                    <Box component="i" className="ri-database-2-line" sx={{ color: 'text.secondary' }} />
                    {`${v.namespace}/${v.claim}`}
                    <Typography component="span" variant="caption" sx={{ color: 'text.secondary' }}>{`${v.size} · ${v.storage}`}</Typography>
                  </Typography>
                ))}
              </>
            )}
            {removal?.leftovers && (
              <>
                <Typography variant="body2">{t('uninstall.leftovers')}</Typography>
                <CommandsBlock commands={removal.leftovers.commands} />
              </>
            )}
            {removal?.error && <Alert severity="error">{t(`error.${KNOWN_ERRORS.has(removal.error) ? removal.error : 'generic'}`, { missing: '', nodes: '', lb: '', address: '', detail: '', storages: '' })}</Alert>}
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setRemoving(null)} disabled={busy}>{t('dialog.cancel')}</Button>
            {!removal?.leftovers && !removal?.volumes && (
              <Button variant="contained" color="error" disabled={busy} onClick={() => uninstall(removing)}>{t('uninstall.confirm')}</Button>
            )}
          </DialogActions>
        </Dialog>
      )}
    </Panel>
  )
}
