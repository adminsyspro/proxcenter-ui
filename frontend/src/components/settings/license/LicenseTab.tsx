'use client'

import { useEffect, useMemo, useRef, useState } from 'react'

import { useLocale, useTranslations } from 'next-intl'

import {
  Alert, Box, Button, Card, CardContent, Checkbox, Dialog, DialogActions, DialogContent, DialogTitle,
  FormControl, FormControlLabel, InputLabel, LinearProgress, MenuItem, Select, TextField, Typography, useTheme,
} from '@mui/material'

import { useLicense } from '@/contexts/LicenseContext'
import { useLicenseManagement } from '@/hooks/useLicenseManagement'
import { isMultiLicenseEnabled } from '@/lib/features'
import { Features, effectiveHasFeature, optionDisplayName } from '@/lib/license/features'
import VdiLicenceAlert from '@/components/license/VdiLicenceAlert'
import { useSWRFetch } from '@/hooks/useSWRFetch'
import type { LicenceUsage } from '@/lib/license/usage/read'
import { useK8sNodeQuota } from '@/components/k8s/license/useK8sNodeQuota'
import { buildLicenseAlerts, buildLicenseSummary } from '@/lib/license/summary'
import type { LicenseStatus } from '@/lib/license/summary'
import { buildLicenseTableRows, computePerTenantRollup } from '@/lib/license/view'
import type { ImportedLicenseDTO } from '@/lib/license/view'

import ExcludedClustersSection from './ExcludedClustersSection'
import LicenseActions, { FingerprintRow } from './LicenseActions'
import LicenseAlerts from './LicenseAlerts'
import LicenseSummaryCard from './LicenseSummaryCard'
import LicensesSection, { countingRows, licenseName, usageTarget } from './LicensesSection'
import LicenseUsageDialog, { type UsageTarget } from './LicenseUsageDialog'
import type { LicenseSectionRow } from './LicensesSection'
import type { LicenseAlertHandlers } from './LicenseAlerts'
import PairingPanel from './PairingPanel'
import { SUBSCRIBE_URL, portalAccountUrl } from './format'

// Told inside the card's source fact rather than as a banner.
const SYNC_ALERTS = new Set(['syncFailing', 'syncFailingNoLease'])

const CHECKIN_POLL_MS = 5000
const CHECKIN_POLL_MAX = 15

// What the rest of the app derives from the license: when a check-in brings
// or takes away a key, the feature gates and the imports list must follow.
// A PVE connection, for the import cluster picker and the per-tenant rollup.
interface PveConnection {
  id: string
  name: string
  type: string
  tenantId: string
  hosts?: unknown[]
}

interface TenantRef {
  id: string
  name: string
}

// What the license management hook resolves to after an action.
type ActionResult =
  | { readonly success: true }
  | { readonly success: false; readonly error?: string; readonly code?: string; readonly expected?: string; readonly actual?: string }
type ActionFailure = Extract<ActionResult, { success: false }>

// A type guard, so the build's non-strict check narrows the result too.
const failed = (result: ActionResult): result is ActionFailure => !result.success

const errorText = (e: unknown): string | undefined => (e instanceof Error ? e.message : undefined)

interface MappingTarget {
  rowId: string
  licenseId: string
}

function licenseSignature(status: LicenseStatus | null) {
  if (!status) return null

  return JSON.stringify([
    !!status.licensed,
    status.license_id || '',
    status.lease_error || '',
    status.lease_until || '',
    (status.connection?.held || []).map(h => `${h.license_id}:${h.lost ? 1 : 0}`),
  ])
}

export default function LicenseTab() {
  const t = useTranslations()
  const locale = useLocale()
  const theme = useTheme()
  const { refresh: refreshLicenseContext } = useLicense()

  const {
    licenseStatus: rawLicenseStatus, loading, error, success, activating, setError, setSuccess,
    handleActivate: hookActivate, handleDeactivate: hookDeactivate, loadLicenseStatus,
    downloadLicenseRequest, resetInstallIdentity, refreshLicenseStatus, startConnection, cancelConnection, checkinNow,
  } = useLicenseManagement()
  const licenseStatus: LicenseStatus | null = rawLicenseStatus
  // The K8S add-on row says how many of its nodes are in use (all tenants).
  const { figures: k8sFigures, reload: rereadK8s } = useK8sNodeQuota(effectiveHasFeature(licenseStatus, Features.KUBERNETES))

  const hasVdi = effectiveHasFeature(licenseStatus, Features.VDI)
  const { data: vdiUsage, mutate: rereadVdi } = useSWRFetch<{ data: LicenceUsage }>(hasVdi ? '/api/v1/license/usage/vdi' : null, { refreshInterval: 30_000 })
  const vdi = hasVdi ? vdiUsage?.data ?? null : null
  const [usageOf, setUsageOf] = useState<UsageTarget | null>(null)
  const [openVdi, setOpenVdi] = useState(() => typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('usage') === 'vdi')
  // Another key may allow another number: what is shown is read again with it.
  const terms = JSON.stringify(licenseStatus?.option_terms ?? null)
  const termsShown = useRef(terms)
  useEffect(() => {
    if (termsShown.current === terms) return
    termsShown.current = terms
    rereadK8s()
    void rereadVdi()
  }, [terms, rereadK8s, rereadVdi])

  const [licenseKey, setLicenseKey] = useState('')
  const [keyDialogOpen, setKeyDialogOpen] = useState(false)
  const [deactivateDialogOpen, setDeactivateDialogOpen] = useState(false)
  const [resetIdentityOpen, setResetIdentityOpen] = useState(false)
  const [offlineOpen, setOfflineOpen] = useState(false) // the offline licensing steps, before the request download
  const [bindingMismatch, setBindingMismatch] = useState<{ expected?: string; actual?: string } | null>(null) // { expected, actual } from a refused activation

  const offline = !!licenseStatus?.offline
  const install = licenseStatus?.install || null
  const canSign = install?.can_sign !== false
  const connection = licenseStatus?.connection || null
  const [connectBusy, setConnectBusy] = useState(false)
  const [disconnectOpen, setDisconnectOpen] = useState(false)
  const prevConnStatus = useRef(connection?.status)
  const checkinPoll = useRef<ReturnType<typeof setInterval> | null>(null)
  const lastCheckinAt = useRef(connection?.last_checkin_at ?? null)
  const connectionMounted = useRef(true)

  const stopCheckinPoll = () => {
    clearInterval(checkinPoll.current ?? undefined)
    checkinPoll.current = null
  }

  useEffect(() => {
    connectionMounted.current = true

    return () => {
      connectionMounted.current = false
      stopCheckinPoll()
    }
  }, [])

  useEffect(() => { lastCheckinAt.current = connection?.last_checkin_at ?? null }, [connection?.last_checkin_at])

  // Poll every 3 s while a pairing is pending; nobody else polls the status.
  useEffect(() => {
    if (connection?.status !== 'pairing') return undefined
    const id = setInterval(() => { void refreshLicenseStatus() }, 3000)

    return () => clearInterval(id)
  }, [connection?.status, refreshLicenseStatus])

  // Unlock app-wide features only after pairing or recovery succeeds.
  useEffect(() => {
    const previous = prevConnStatus.current

    prevConnStatus.current = connection?.status
    if ((previous === 'pairing' || previous === 'disconnected') && connection?.status === 'connected') {
      void refreshLicenseContext()
      void refreshLicenseStatus()
    }
  }, [connection?.status, refreshLicenseContext, refreshLicenseStatus])

  const connectErrorMessage = (result: ActionFailure) => {
    if (result.code === 'CONNECT_DISABLED') return t('settings.licenseConnectionUnavailable')
    if (result.code === 'IDENTITY_SIGNING_UNAVAILABLE') return t('settings.licenseSigningUnavailable')
    if (result.code === 'PORTAL_UNREACHABLE') return result.error ? `${t('settings.licenseConnectionFailed')}: ${result.error}` : t('settings.licenseConnectionFailed')

    return result.error || t('settings.licenseConnectionFailed')
  }

  const runConnect = async (fn: () => Promise<ActionResult>, okMessage?: string) => {
    setConnectBusy(true); setError(null); setSuccess(null)
    const result = await fn()

    if (!connectionMounted.current) return result
    setConnectBusy(false)
    if (failed(result)) setError(connectErrorMessage(result))
    else if (okMessage) setSuccess(okMessage)

    return result
  }

  const handleConnect = () => runConnect(startConnection)
  const handleCancelPairing = () => runConnect(cancelConnection)

  // The check-in runs at the leader's next tick (up to a minute away on an HA
  // follower): poll quietly until last_checkin_at moves, for about 75 s.
  const handleCheckinNow = async () => {
    const before = connection?.last_checkin_at ?? null
    const result = await runConnect(checkinNow, t('settings.licenseConnectionCheckinQueued'))

    if (!connectionMounted.current || !result?.success) return
    stopCheckinPoll()
    let polls = 0

    checkinPoll.current = setInterval(() => {
      if (lastCheckinAt.current !== before || polls >= CHECKIN_POLL_MAX) {
        stopCheckinPoll()

        return
      }

      polls += 1
      void refreshLicenseStatus()
    }, CHECKIN_POLL_MS)
  }

  const handleDisconnect = async () => { setDisconnectOpen(false); await runConnect(cancelConnection); await refreshLicenseContext() }

  const handleGenerateRequest = async () => {
    setError(null); setSuccess(null)
    const result: ActionResult = await downloadLicenseRequest()

    if (!failed(result)) setSuccess(t('settings.licenseRequestDownloaded'))
    else setError(result.code === 'IDENTITY_SIGNING_UNAVAILABLE' ? t('settings.licenseSigningUnavailable') : (result.error || t('settings.licenseRequestFailed')))
  }

  const handleResetIdentity = async () => {
    setResetIdentityOpen(false)
    setError(null); setSuccess(null)
    const result: ActionResult = await resetInstallIdentity()

    if (!failed(result)) {
      setSuccess(t('settings.licenseIdentityReset'))
      await refreshLicenseContext()
    } else {
      setError(result.error || t('settings.licenseIdentityResetFailed'))
    }
  }

  const handleActivate = async () => {
    setBindingMismatch(null)
    const result: ActionResult = await hookActivate(licenseKey)

    if (!failed(result)) {
      setSuccess(t('settings.licenseActivated'))
      setLicenseKey('')
      setKeyDialogOpen(false)
    } else if (result.code === 'LICENSE_BINDING_MISMATCH') {
      setBindingMismatch({ expected: result.expected, actual: result.actual })
      setKeyDialogOpen(false)
    } else {
      setError(result.error || t('settings.activationFailed'))
    }
  }

  const handleDeactivate = async () => {
    setDeactivateDialogOpen(false)
    const result: ActionResult = await hookDeactivate()

    if (!failed(result)) setSuccess(t('settings.licenseDeactivated'))
    else setError(result.error || t('settings.deactivationFailed'))
  }

  // ── Multi-license (imports) ──
  const [mlEnabled, setMlEnabled] = useState(false)
  const [imports, setImports] = useState<ImportedLicenseDTO[]>([])
  const [pveConns, setPveConns] = useState<PveConnection[]>([])      // for the import modal's cluster picker + rollup
  const [tenantNames, setTenantNames] = useState<Record<string, string>>({})
  const [importOpen, setImportOpen] = useState(false)
  const [importBlob, setImportBlob] = useState('')
  const [importConnId, setImportConnId] = useState('')
  const [importing, setImporting] = useState(false)
  const [removeTarget, setRemoveTarget] = useState<MappingTarget | null>(null) // {rowId, licenseId} | null
  const [editMapTarget, setEditMapTarget] = useState<MappingTarget | null>(null) // {rowId, licenseId} | null
  const [editMapSelected, setEditMapSelected] = useState<string[]>([])
  const [savingMap, setSavingMap] = useState(false)
  const [excludeOpen, setExcludeOpen] = useState(false) // the dialog that declares a cluster outside the license
  const [excluding, setExcluding] = useState<string | null>(null) // connection id whose exclusion is being changed

  const loadImports = async () => {
    try {
      const res = await fetch('/api/v1/license/imports')

      if (isMultiLicenseEnabled(res.status)) {
        const data = await res.json().catch(() => ({}))

        setMlEnabled(true)
        setImports(Array.isArray(data?.imports) ? data.imports : [])
      } else {
        setMlEnabled(false)
        setImports([])
      }
    } catch {
      setMlEnabled(false)
    }
  }

  useEffect(() => { void loadImports() }, [])

  const signature = licenseSignature(licenseStatus)
  const prevSignature = useRef(signature)

  useEffect(() => {
    const previous = prevSignature.current

    prevSignature.current = signature
    if (previous === null || signature === null || previous === signature) return
    void refreshLicenseContext()
    void loadImports()
  }, [signature, refreshLicenseContext])

  useEffect(() => {
    if (!mlEnabled) return
    fetch('/api/v1/connections')
      .then(r => (r.ok ? r.json() : null))
      .then((j: { data?: PveConnection[] } | null) => setPveConns((j?.data || []).filter(c => c.type === 'pve')))
      .catch(() => {})
    fetch('/api/v1/tenants')
      .then(r => (r.ok ? r.json() : null))
      .then((j: { data?: TenantRef[] } | null) => {
        const m: Record<string, string> = {}

        for (const tt of (j?.data || [])) m[tt.id] = tt.name
        setTenantNames(m)
      })
      .catch(() => {})
  }, [mlEnabled])

  const licenseRows = useMemo(() => buildLicenseTableRows(licenseStatus || {}, imports), [licenseStatus, imports])

  const heldById = useMemo(() => new Map((offline ? [] : connection?.held || []).map(h => [h.license_id, h])), [offline, connection])

  // A held license the table does not list because it moved to another
  // instance (still usable here in its grace period) keeps its own row. One
  // only missing locally (a deactivated primary) comes back at the next sync.
  const tableRows = useMemo((): LicenseSectionRow[] => {
    if (licenseRows.length === 0) return licenseRows
    const listed = new Set(licenseRows.map(r => r.licenseId))
    const extra = [...heldById.values()].filter(h => h.lost && !listed.has(h.license_id)).map((h): LicenseSectionRow => ({
      rowId: `held-${h.license_id}`, licenseId: h.license_id, role: h.kind === 'option' ? 'option' : 'import', edition: '', label: h.label,
      licensedTo: '', usedNodes: 0, maxNodes: 0, unlimited: false, expiresAt: null, clusterUuid: null, connectionIds: [], state: 'unknown',
      exceeded: false, capabilities: [], quantities: {}, heldOnly: true,
    }))

    return extra.length ? [...licenseRows, ...extra] : licenseRows
  }, [licenseRows, heldById])

  const connName = useMemo(() => {
    const m: Record<string, string> = {}

    for (const c of pveConns) m[c.id] = c.name

    return m
  }, [pveConns])

  // connectionId -> import rowId (import rows only; connections under the primary stay freely mappable)
  const connToImport = useMemo(() => {
    const m: Record<string, string> = {}

    for (const r of licenseRows) {
      if (r.role !== 'import') continue
      for (const cid of r.connectionIds || []) m[cid] = r.rowId
    }

    return m
  }, [licenseRows])

  const perTenant = useMemo(() => {
    const perLicense = licenseStatus?.node_status?.per_license || []
    const connToTenant: Record<string, string> = {}

    for (const c of pveConns) connToTenant[c.id] = c.tenantId

    return computePerTenantRollup(perLicense, connToTenant, tenantNames)
  }, [licenseStatus, pveConns, tenantNames])

  const submitImport = async () => {
    setImporting(true); setError(null); setSuccess(null)
    try {
      const cleaned = importBlob.split('\n').map(l => l.trimEnd()).join('\n').trim()
      const res = await fetch('/api/v1/license/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ license: cleaned, connection_id: importConnId || undefined }),
      })
      const data = await res.json().catch(() => ({}))

      if (!res.ok) throw new Error(data?.error || t('settings.licenseImportFailed'))
      setImportOpen(false); setImportBlob(''); setImportConnId('')
      // A newer key with the same license id replaced the stored one in
      // place, its clusters kept (roadmap#58).
      setSuccess(t(data?.replaced ? 'settings.licenseImportReplaced' : 'settings.licenseImportSuccess'))
      await loadImports(); await loadLicenseStatus()
    } catch (e) {
      setError(errorText(e) || t('settings.licenseImportFailed'))
    } finally { setImporting(false) }
  }

  const confirmRemove = async () => {
    const target = removeTarget

    setRemoveTarget(null)
    if (!target) return
    try {
      const res = await fetch(`/api/v1/license/import/${encodeURIComponent(target.rowId)}`, { method: 'DELETE' })
      const data = await res.json().catch(() => ({}))

      if (!res.ok) throw new Error(data?.error || t('settings.licenseRemoveFailed'))
      setSuccess(t('settings.licenseRemoveSuccess'))
      await loadImports(); await loadLicenseStatus()
    } catch (e) {
      setError(errorText(e) || t('settings.licenseRemoveFailed'))
    }
  }

  const openEditMapping = (row: LicenseSectionRow) => {
    setEditMapTarget({ rowId: row.rowId, licenseId: row.licenseId })
    setEditMapSelected(row.connectionIds || [])
  }

  const toggleMapConn = (cid: string) => {
    setEditMapSelected(prev => (prev.includes(cid) ? prev.filter(x => x !== cid) : [...prev, cid]))
  }

  const submitEditMapping = async () => {
    if (!editMapTarget) return
    setSavingMap(true); setError(null); setSuccess(null)
    try {
      const res = await fetch(`/api/v1/license/import/${encodeURIComponent(editMapTarget.rowId)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ connection_ids: editMapSelected }),
      })
      const data = await res.json().catch(() => ({}))

      if (!res.ok) throw new Error(data?.error || t('settings.licenseMappingFailed'))
      setEditMapTarget(null)
      setSuccess(t('settings.licenseMappingSuccess'))
      await loadImports(); await loadLicenseStatus()
    } catch (e) {
      setError(errorText(e) || t('settings.licenseMappingFailed'))
    } finally { setSavingMap(false) }
  }

  // ── Clusters outside the license (roadmap#58) ──
  const excluded = useMemo(() => licenseStatus?.node_status?.excluded || [], [licenseStatus])
  const countedConns = useMemo(() => {
    const out = new Set(excluded.map(e => e.connection_id))

    return pveConns.filter(c => !out.has(c.id))
  }, [pveConns, excluded])

  const setExclusion = async (connectionId: string, value: boolean) => {
    setExcluding(connectionId); setError(null); setSuccess(null)
    try {
      const res = await fetch(`/api/v1/license/exclusions/${encodeURIComponent(connectionId)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ excluded: value }),
      })
      const data = await res.json().catch(() => ({}))

      if (!res.ok) throw new Error(data?.error || t('settings.licenseTab.excluded.failed'))
      if (value) setExcludeOpen(false)
      setSuccess(t(value ? 'settings.licenseTab.excluded.excludedOk' : 'settings.licenseTab.excluded.includedOk'))
      await loadImports(); await loadLicenseStatus()
    } catch (e) {
      setError(errorText(e) || t('settings.licenseTab.excluded.failed'))
    } finally { setExcluding(null) }
  }

  const summary = useMemo(() => (licenseStatus ? buildLicenseSummary(licenseStatus, tableRows) : null), [licenseStatus, tableRows])
  const alerts = useMemo(() => (licenseStatus ? buildLicenseAlerts(licenseStatus, { bindingMismatch: !!bindingMismatch }) : []), [licenseStatus, bindingMismatch])

  if (loading) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', py: 4 }}>
        <LinearProgress sx={{ width: 200 }} />
      </Box>
    )
  }

  const busy = connectBusy || activating
  const licensed = summary?.state === 'licensed' || summary?.state === 'expired'
  const awaiting = summary?.state === 'awaiting'
  const connectable = !offline && !!connection?.available
  const pairing = connectable && connection?.status === 'pairing'
  // Several licenses, or any import: an import is always listed with its
  // state, even alone (standing in for the primary, or granting nothing).
  const showTable = tableRows.length > 1 || tableRows.some(r => r.role !== 'primary')
  // From the VDI page, whose banner leads to the detail of its licence.
  const vdiRow = openVdi ? tableRows.find(r => countingRows(tableRows, Features.VDI).has(r.rowId)) : undefined
  if (vdiRow) {
    setOpenVdi(false)
    setUsageOf(usageTarget(vdiRow, 'vdi', licenseName(vdiRow, heldById.get(vdiRow.licenseId), t), t, locale))
  }
  const onlyRow = showTable ? undefined : tableRows[0]
  const primaryInTable = showTable && tableRows.some(r => r.role === 'primary')
  // An import stands in for the primary: the alert explains what the primary
  // needs, the header keeps its deactivate action since it has no row.
  const standIn = licenseStatus?.effective_source?.kind === 'import' ? licenseStatus.primary_problem || null : null
  const binding = bindingMismatch
    ? { expected: bindingMismatch.expected, actual: bindingMismatch.actual }
    : licenseStatus?.binding_error ? { expected: licenseStatus.bound_fingerprint || '', actual: install?.fingerprint || '' } : null
  const standInBinding = standIn?.reason === 'bound_elsewhere' ? { expected: standIn.bound_fingerprint || '', actual: install?.fingerprint || '' } : null
  const fingerprints = (b: { expected?: string; actual?: string }) => (
    <Box sx={{ display: 'grid', gap: 0.75 }}>
      <FingerprintRow label={t('settings.licenseBindingExpected')} value={b.expected} t={t} />
      <FingerprintRow label={t('settings.licenseBindingActual')} value={b.actual} t={t} />
    </Box>
  )
  const portalLinked = connectable && licenseStatus?.binding === 'connected'
  const alertHandlers: LicenseAlertHandlers = {
    addNodes: SUBSCRIBE_URL,
    // Only a multi-license orchestrator knows how to exclude a cluster.
    ...(mlEnabled ? { excludeCluster: () => setExcludeOpen(true) } : {}),
    renew: portalLinked ? portalAccountUrl(connection?.portal_url) : SUBSCRIBE_URL,
    openAccount: portalAccountUrl(connection?.portal_url),
    sync: handleCheckinNow,
    requestFile: handleGenerateRequest,
    resetIdentity: () => setResetIdentityOpen(true),
    reconnect: handleConnect,
  }

  return (
    <Box>
      {error && <Alert severity='error' sx={{ mb: 2 }}>{error}</Alert>}
      {success && <Alert severity='success' sx={{ mb: 2 }}>{success}</Alert>}

      {!licenseStatus ? (
        <Card variant='outlined' sx={{ mb: 2 }}>
          <CardContent sx={{ p: 3, display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap' }}>
            <Box sx={{ flex: 1 }}>
              <Typography variant='subtitle1' sx={{ fontWeight: 600 }}>{t('settings.licenseTab.summary.unknownTitle')}</Typography>
              <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('settings.licenseTab.summary.unknownBody')}</Typography>
            </Box>
            <Button variant='outlined' size='small' onClick={() => loadLicenseStatus()} startIcon={<i className='ri-refresh-line' />}>{t('settings.licenseTab.actions.retry')}</Button>
          </CardContent>
        </Card>
      ) : (
        <>
          {vdi?.vdi && <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1.5, mb: 2, '&:empty': { display: 'none' } }}><VdiLicenceAlert licence={{ provider: true, ...vdi.vdi, now: vdi.now, highest: vdi.highest }} /></Box>}
          {pairing && <PairingPanel connection={connection} t={t} busy={busy} onCancel={handleCancelPairing} />}
          {/* summary is set whenever licenseStatus is. */}
          {summary && !(pairing && !licensed && !awaiting) && (
            <LicenseSummaryCard
              summary={summary} alerts={alerts} t={t} locale={locale} busy={busy} canConnect={connectable && !(['connected', 'disconnected'] as Array<string | undefined>).includes(connection?.status)}
              syncAlert={alerts.find(a => SYNC_ALERTS.has(a.id)) || null}
              actions={(
                <LicenseActions
                  t={t} busy={busy} install={install} canSign={canSign} licensed={licensed} fingerprintOnly={!licensed && !awaiting} awaiting={awaiting}
                  showImport={mlEnabled && !showTable} showDeactivate={licensed && !primaryInTable && standIn?.reason !== 'absent'}
                  connection={connectable && !pairing ? connection : null}
                  onSync={handleCheckinNow} onConnect={handleConnect} onDisconnect={() => setDisconnectOpen(true)}
                  onRequestFile={handleGenerateRequest} onActivateKey={() => setKeyDialogOpen(true)} onResetIdentity={() => setResetIdentityOpen(true)}
                  onImport={() => { setImportBlob(''); setImportConnId(''); setImportOpen(true) }} onDeactivate={() => setDeactivateDialogOpen(true)}
                />
              )}
              // Alone, the license has no row to open its detail from.
              onOpenUsage={onlyRow ? () => setUsageOf(usageTarget(onlyRow, 'proxmox', licenseName(onlyRow, undefined, t), t, locale)) : undefined}
              onConnect={handleConnect} onHaveKey={() => setKeyDialogOpen(true)} onNoInternet={() => setOfflineOpen(true)} onRenewWithFile={handleGenerateRequest}
            />
          )}
          <LicenseAlerts alerts={alerts.filter(a => !SYNC_ALERTS.has(a.id))} t={t} locale={locale} busy={busy} handlers={alertHandlers} details={{
            ...(binding ? { binding: fingerprints(binding) } : {}),
            ...(standInBinding ? { standIn: fingerprints(standInBinding) } : {}),
          }} />
          {showTable && (
            <LicensesSection
              rows={tableRows} held={heldById} t={t} locale={locale} connName={connName} canImport={mlEnabled} perTenant={perTenant}
              effectiveLicenseId={standIn ? licenseStatus.effective_source?.license_id : null} fleetExceeded={!!licenseStatus.node_status?.exceeded}
              onImport={() => { setImportBlob(''); setImportConnId(''); setImportOpen(true) }}
              onEditMapping={openEditMapping}
              onRemove={row => setRemoveTarget({ rowId: row.rowId, licenseId: row.licenseId })}
              onDeactivate={() => setDeactivateDialogOpen(true)}
              k8sUsage={k8sFigures} vdiUsage={vdi && { used: vdi.now, licensed: vdi.licensed }} onOpen={setUsageOf}
            />
          )}
          {mlEnabled && licensed && (
            <ExcludedClustersSection
              excluded={excluded} connName={connName} t={t} busyId={excluding}
              onExclude={() => setExcludeOpen(true)} onInclude={id => setExclusion(id, false)}
            />
          )}
        </>
      )}

      <LicenseUsageDialog target={usageOf} onClose={() => setUsageOf(null)} onChanged={() => void rereadVdi()} />

      {/* Activate a license key */}
      <Dialog open={keyDialogOpen} onClose={() => setKeyDialogOpen(false)} maxWidth='sm' fullWidth>
        <DialogTitle>{t('settings.licenseTab.advanced.activateKey')}</DialogTitle>
        <DialogContent>
          <TextField
            fullWidth multiline rows={4} sx={{ mt: 1 }}
            label={t('settings.licenseKey')}
            placeholder={t('settings.licenseKeyPlaceholder')}
            value={licenseKey}
            onChange={e => { setLicenseKey(e.target.value); setBindingMismatch(null) }}
            slotProps={{ input: { sx: { fontFamily: 'JetBrains Mono, monospace', fontSize: '0.85rem' } } }}
          />
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setKeyDialogOpen(false)} variant='outlined'>{t('common.cancel')}</Button>
          <Button variant='contained' disabled={!licenseKey.trim() || activating} onClick={handleActivate}
            startIcon={activating ? <i className='ri-loader-4-line' /> : <i className='ri-check-line' />}>
            {activating ? t('settings.activating') : t('settings.activateLicense')}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Deactivate Confirmation Dialog */}
      <Dialog open={deactivateDialogOpen} onClose={() => setDeactivateDialogOpen(false)} maxWidth='xs' fullWidth>
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <i className='ri-error-warning-line' style={{ color: 'var(--mui-palette-error-main)', fontSize: 24 }} />
          {t('settings.deactivateLicense')}
        </DialogTitle>
        <DialogContent><Typography>{t('settings.confirmDeactivateLicense')}</Typography></DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setDeactivateDialogOpen(false)} variant='outlined'>{t('common.cancel')}</Button>
          <Button onClick={handleDeactivate} variant='contained' color='error' startIcon={<i className='ri-delete-bin-line' />}>{t('settings.deactivateLicense')}</Button>
        </DialogActions>
      </Dialog>

      {/* Offline licensing: the steps first, the request file download last */}
      <Dialog open={offlineOpen} onClose={() => setOfflineOpen(false)} maxWidth='sm' fullWidth>
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <i className='ri-wifi-off-line' style={{ fontSize: 22 }} />
          {t('settings.licenseTab.offline.title')}
        </DialogTitle>
        <DialogContent>
          <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('settings.licenseTab.offline.intro')}</Typography>
          <Box component='ol' sx={{ pl: 2.5, mt: 1.5, mb: 0, display: 'grid', gap: 1 }}>
            {[1, 2, 3, 4].map(n => (
              <Typography key={n} component='li' variant='body2'>
                {t(`settings.licenseTab.offline.step${n}`, { haveKey: t('settings.licenseTab.summary.haveKey') })}
              </Typography>
            ))}
          </Box>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setOfflineOpen(false)} variant='outlined'>{t('common.close')}</Button>
          <Button variant='contained' disabled={busy || !canSign} onClick={() => { setOfflineOpen(false); void handleGenerateRequest() }} startIcon={<i className='ri-download-2-line' />}>
            {t('settings.licenseTab.offline.download')}
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog open={resetIdentityOpen} onClose={() => setResetIdentityOpen(false)} maxWidth='sm' fullWidth>
        <DialogTitle>{t('settings.licenseResetIdentityConfirmTitle')}</DialogTitle>
        <DialogContent><Typography variant='body2'>{t('settings.licenseResetIdentityConfirm')}</Typography></DialogContent>
        <DialogActions>
          <Button onClick={() => setResetIdentityOpen(false)}>{t('common.cancel')}</Button>
          <Button color='warning' variant='contained' onClick={handleResetIdentity} disabled={activating}>{t('settings.licenseResetIdentity')}</Button>
        </DialogActions>
      </Dialog>

      <Dialog open={disconnectOpen} onClose={() => setDisconnectOpen(false)} maxWidth='sm' fullWidth>
        <DialogTitle>{t('settings.licenseConnectionDisconnectConfirmTitle')}</DialogTitle>
        <DialogContent><Typography variant='body2'>{t('settings.licenseConnectionDisconnectConfirm')}</Typography></DialogContent>
        <DialogActions>
          <Button onClick={() => setDisconnectOpen(false)}>{t('common.cancel')}</Button>
          <Button color='error' variant='contained' onClick={handleDisconnect} disabled={connectBusy}>{t('settings.licenseConnectionDisconnect')}</Button>
        </DialogActions>
      </Dialog>

      {/* Import additional license */}
      <Dialog open={importOpen} onClose={() => setImportOpen(false)} maxWidth='sm' fullWidth>
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <i className='ri-add-circle-line' style={{ fontSize: 22 }} />
          {t('settings.licenseImportDialogTitle')}
        </DialogTitle>
        <DialogContent>
          <TextField fullWidth multiline rows={4} sx={{ mt: 1, mb: 2 }}
            label={t('settings.licenseImportBlobLabel')}
            placeholder={t('settings.licenseImportBlobPlaceholder')}
            value={importBlob}
            onChange={e => setImportBlob(e.target.value)}
          />
          <FormControl fullWidth size='small'>
            <InputLabel>{t('settings.licenseImportConnLabel')}</InputLabel>
            <Select label={t('settings.licenseImportConnLabel')} value={importConnId} onChange={e => setImportConnId(e.target.value)}>
              <MenuItem value=''>{t('settings.licenseImportConnNone')}</MenuItem>
              {pveConns.map(c => (
                <MenuItem key={c.id} value={c.id}>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                    {(c.hosts?.length || 0) > 1
                      ? <i className='ri-server-line' style={{ fontSize: 16, opacity: 0.7 }} />
                      : <img src={theme.palette.mode === 'dark' ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt='' width={16} height={16} />}
                    {c.name}
                  </Box>
                </MenuItem>
              ))}
            </Select>
          </FormControl>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setImportOpen(false)} variant='outlined'>{t('common.cancel')}</Button>
          <Button onClick={submitImport} variant='contained' disabled={!importBlob.trim() || importing}
            startIcon={importing ? <i className='ri-loader-4-line' /> : <i className='ri-check-line' />}>
            {t('settings.licenseImportSubmit')}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Remove import confirmation */}
      <Dialog open={!!removeTarget} onClose={() => setRemoveTarget(null)} maxWidth='xs' fullWidth>
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <i className='ri-error-warning-line' style={{ color: 'var(--mui-palette-error-main)', fontSize: 22 }} />
          {t('settings.licenseRemoveImport')}
        </DialogTitle>
        <DialogContent>
          <Typography>
            {(() => {
              const targetRow = licenseRows.find(r => r.rowId === removeTarget?.rowId)

              return targetRow?.role === 'option'
                ? t('settings.licenseRemoveOptionConfirm', { feature: targetRow.capabilities.map(optionDisplayName).join(', ') })
                : t('settings.licenseRemoveConfirm')
            })()}
          </Typography>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setRemoveTarget(null)} variant='outlined'>{t('common.cancel')}</Button>
          <Button onClick={confirmRemove} variant='contained' color='error' startIcon={<i className='ri-delete-bin-line' />}>{t('settings.licenseRemoveImport')}</Button>
        </DialogActions>
      </Dialog>

      {/* Declare a cluster outside the license */}
      <Dialog open={excludeOpen} onClose={() => setExcludeOpen(false)} maxWidth='sm' fullWidth>
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <i className='ri-forbid-line' style={{ fontSize: 22 }} />
          {t('settings.licenseTab.excluded.dialogTitle')}
        </DialogTitle>
        <DialogContent>
          <Typography variant='caption' sx={{ opacity: 0.7, display: 'block', mb: 1.5 }}>{t('settings.licenseTab.excluded.help')}</Typography>
          {countedConns.length === 0 ? (
            <Typography variant='body2' sx={{ color: 'text.secondary' }}>{t('settings.licenseTab.excluded.allExcluded')}</Typography>
          ) : (
            <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
              {countedConns.map(c => (
                <Box key={c.id} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  {(c.hosts?.length || 0) > 1
                    ? <i className='ri-server-line' style={{ fontSize: 16, opacity: 0.7 }} />
                    : <img src={theme.palette.mode === 'dark' ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt='' width={16} height={16} />}
                  <Typography variant='body2' sx={{ flex: 1, minWidth: 0 }} noWrap>{c.name}</Typography>
                  <Button size='small' variant='outlined' disabled={!!excluding} onClick={() => setExclusion(c.id, true)}>
                    {t('settings.licenseTab.excluded.excludeOne')}
                  </Button>
                </Box>
              ))}
            </Box>
          )}
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setExcludeOpen(false)} variant='outlined'>{t('common.close')}</Button>
        </DialogActions>
      </Dialog>

      {/* Edit license mapping */}
      <Dialog open={!!editMapTarget} onClose={() => setEditMapTarget(null)} maxWidth='sm' fullWidth>
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <i className='ri-links-line' style={{ fontSize: 22 }} />
          {t('settings.licenseEditMappingTitle')}
        </DialogTitle>
        <DialogContent>
          <Typography variant='caption' sx={{ opacity: 0.7, display: 'block', mb: 1.5 }}>{t('settings.licenseEditMappingHint')}</Typography>
          <Box sx={{ display: 'flex', flexDirection: 'column' }}>
            {pveConns.map(c => {
              const takenByOther = !!(editMapTarget && connToImport[c.id] && connToImport[c.id] !== editMapTarget.rowId)

              return (
                <FormControlLabel key={c.id}
                  control={<Checkbox size='small' checked={editMapSelected.includes(c.id)} disabled={takenByOther} onChange={() => toggleMapConn(c.id)} />}
                  label={
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                      {(c.hosts?.length || 0) > 1
                        ? <i className='ri-server-line' style={{ fontSize: 16, opacity: 0.7 }} />
                        : <img src={theme.palette.mode === 'dark' ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt='' width={16} height={16} />}
                      <span>{takenByOther ? `${c.name} (${t('settings.licenseConnCoveredByOther')})` : c.name}</span>
                    </Box>
                  } />
              )
            })}
          </Box>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setEditMapTarget(null)} variant='outlined'>{t('common.cancel')}</Button>
          <Button onClick={submitEditMapping} variant='contained' disabled={savingMap}
            startIcon={savingMap ? <i className='ri-loader-4-line' /> : <i className='ri-check-line' />}>
            {t('settings.licenseMappingSave')}
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  )
}
