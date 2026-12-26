// src/components/settings/ConnectionDialog.tsx
// Dialog pour ajouter/modifier une connexion PVE/PBS avec support SSH
'use client'

import { useState, useEffect, useMemo } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'

import { secretRetypeText } from '@/lib/crypto/secretRetypeText'
import { useTheme } from '@mui/material/styles'

import {
  Accordion,
  AccordionDetails,
  AccordionSummary,
  Alert,
  Autocomplete,
  Box,
  Button,
  Chip,
  CircularProgress,
  Collapse,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  FormControl,
  FormControlLabel,
  FormHelperText,
  IconButton,
  InputAdornment,
  InputLabel,
  MenuItem,
  Select,
  Slider,
  Switch,
  Tab,
  Tabs,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip,
  Typography,
} from '@mui/material'
import MuiLink from '@mui/material/Link'

import { COUNTRIES, findCountry } from '@/lib/utils/countries'
import { CountryFlag } from '@/components/ui/CountryFlag'
import NumericTextField from '@/components/ui/NumericTextField'
import { useTenant } from '@/contexts/TenantContext'
import { useCopyToClipboard } from '@/lib/clipboard'
import { isPartialIPv4Cidr, isValidCidr } from '@/lib/net/cidr'
import type { SshHostKeyRefusal } from './hostKeyRefusal'
import NodeSshEndpointsEditor from '@/components/ssh/NodeSshEndpointsEditor'
import { formatSshEndpoint } from '@/lib/ssh/node-endpoint-core'
import { sudoProfilesFor, type SudoCheck } from '@/lib/ssh/sudo'
import SudoCheckLines, { NotDeployedLine, profilesAbsentEverywhere, uniformSudoCheck } from './SudoCheckLines'
import { useLicense, Features } from '@/contexts/LicenseContext'
import LogCollectionTab from './connection/LogCollectionTab'
import TlsTrustDialog from './TlsTrustDialog'
import type { TlsConfirmationView } from '@/lib/connections/tlsTrustService'
import { isZeroRateLimitValid, ZERO_RATE_LIMIT_MAX_MBPS } from '@/lib/migration/warm/zero-rate'
import ZeroRateSlider from '@/components/migration/ZeroRateSlider'
import CopyRateLimitField from '@/components/migration/CopyRateLimitField'
import { DEFAULT_INTEGRITY_SETTINGS, INTEGRITY_REGION_COUNT_MAX, INTEGRITY_REGION_SIZE_MIB_MAX, estimateIntegritySecondsPerDisk, integritySettingsFromConnection } from '@/lib/migration/integrity-settings'
import { MIGRATION_LIMIT_MAX, MIGRATION_PARALLEL_DEFAULT, MIGRATION_PER_NODE_DEFAULT, MIGRATION_PER_SOURCE_HOST_DEFAULT } from '@/lib/migration/migration-limits'
import { SYNC_INTERVAL_DEFAULT_SEC, SYNC_INTERVAL_STEPS_SEC, formatSyncInterval, syncIntervalStepIndex } from '@/lib/migration/warm/sync-interval'

export type ConnectionFormData = {
  name: string
  baseUrl: string
  behindProxy: boolean
  insecureTLS: boolean
  /** PVE/PBS: the certificate fingerprint confirmed in TlsTrustDialog (roadmap#226). */
  tlsConfirmFingerprint?: string
  hasCeph: boolean
  /** TCP port of the ceph-exporter on the nodes of this PVE cluster (per-OSD I/O in the Ceph cockpit). */
  cephExporterPort: number
  apiToken: string
  // VMware fields
  subType: string
  vmwareUser: string
  vmwarePassword: string
  vmwareDatacenter: string
  hypervShareName: string
  // Location fields
  latitude: string
  longitude: string
  locationLabel: string
  country: string // ISO-3166-1 alpha-2
  // SSH fields
  sshEnabled: boolean
  sshPort: number
  sshUser: string
  sshAuthMethod: 'key' | 'password' | ''
  sshKey: string
  sshPassphrase: string
  sshPassword: string
  sshUseSudo: boolean
  // Site Recovery replication network (CIDR), PVE only, '' = management network
  replicationNetwork: string
  /** Warm migration zeroing cap of this PVE target, MB/s as typed; '' = unlimited (roadmap#45). */
  warmZeroRateLimitMBps: string
  /** Post-copy integrity check of migrations into this cluster (roadmap#1). */
  integrityCheckEnabled: boolean
  integrityRegionCount: number
  integrityRegionSizeMiB: number
  /** Bulk migration limits (ui#1332): cluster and per node on a PVE target, per ESXi host on a VMware source. */
  migrationMaxParallel: number
  migrationMaxPerNode: number
  migrationMaxPerSourceHost: number
  /** Seconds between two syncs of a warm migration waiting for a manual cutover (VMware, XCP-ng sources). */
  migrationSyncIntervalSec: number
  migrationCopyRateLimitPerHostMBps: number
  // Provider-only, create mode: own the connection by an MSP tenant ('' = pool)
  ownerTenantId: string
}

/**
 * The connection the dialog edits: a row of GET /api/v1/connections, which
 * hands back null, or a number, where the form holds text.
 */
type ConnectionInitialData = Partial<Pick<ConnectionFormData, 'name' | 'baseUrl' | 'behindProxy' | 'insecureTLS' | 'hasCeph' | 'cephExporterPort' | 'sshEnabled' | 'sshPort' | 'sshUser' | 'sshUseSudo'>> & {
  id?: string
  latitude?: string | number | null
  longitude?: string | number | null
  locationLabel?: string | null
  sshAuthMethod?: ConnectionFormData['sshAuthMethod'] | null
  sshKeyConfigured?: boolean
  sshPassConfigured?: boolean
}

export type ConnectionDialogProps = {
  open: boolean
  onClose: () => void
  onSave: (data: ConnectionFormData) => Promise<void>
  /**
   * At least one source hypervisor (VMware, XCP-ng, Nutanix, Hyper-V) is
   * configured. Without one, nothing migrates into a cluster and the
   * Migrations tab of a PVE connection has no meaning, so it is hidden.
   */
  migrationSourcesConfigured?: boolean
  type: 'pve' | 'pbs' | 'vmware' | 'xcpng' | 'hyperv' | 'nutanix'
  initialData?: ConnectionInitialData | null
  mode?: 'create' | 'edit'
  /** The tab the dialog opens on (General when absent, or when that tab is not shown for this connection). */
  initialTab?: ConnectionTabId
}

const defaultFormData: ConnectionFormData = {
  name: '',
  baseUrl: '',
  behindProxy: false,
  insecureTLS: true,
  hasCeph: false,
  cephExporterPort: 9926,
  apiToken: '',
  subType: '',
  vmwareUser: 'root',
  vmwarePassword: '',
  vmwareDatacenter: '',
  hypervShareName: 'VMs',
  latitude: '',
  longitude: '',
  locationLabel: '',
  country: '',
  sshEnabled: false,
  sshPort: 22,
  sshUser: 'root',
  sshAuthMethod: '',
  sshKey: '',
  sshPassphrase: '',
  sshPassword: '',
  sshUseSudo: false,
  replicationNetwork: '',
  warmZeroRateLimitMBps: '',
  integrityCheckEnabled: DEFAULT_INTEGRITY_SETTINGS.enabled,
  integrityRegionCount: DEFAULT_INTEGRITY_SETTINGS.regionCount,
  integrityRegionSizeMiB: DEFAULT_INTEGRITY_SETTINGS.regionSizeMiB,
  migrationMaxParallel: MIGRATION_PARALLEL_DEFAULT,
  migrationMaxPerNode: MIGRATION_PER_NODE_DEFAULT,
  migrationMaxPerSourceHost: MIGRATION_PER_SOURCE_HOST_DEFAULT,
  migrationSyncIntervalSec: SYNC_INTERVAL_DEFAULT_SEC,
  migrationCopyRateLimitPerHostMBps: 0,
  ownerTenantId: '',
}

// Label of where the SSH test took a node's address from.
const SSH_ADDRESS_SOURCE_KEYS = {
  override: 'settings.sshNodeEndpoints.sourceOverride',
  proxmox: 'settings.sshNodeEndpoints.sourceProxmox',
} as const

// The dialog repeats one info bubble next to labels and section titles, and
// one section title shape. Two small components keep them in a single place
// and out of the duplication radar.
function InfoTooltip({ text, size = 14 }: { text: string; size?: number }) {
  const theme = useTheme()

  return (
    <Tooltip
      arrow
      slotProps={{
        tooltip: { sx: { bgcolor: 'background.paper', color: 'text.primary', border: `1px solid ${theme.palette.divider}`, boxShadow: 3, fontSize: '0.75rem' } },
        arrow: { sx: { color: 'background.paper' } },
      }}
      title={
        <Box sx={{ p: 1 }}>
          <Typography variant='caption' sx={{ display: 'block' }}>{text}</Typography>
        </Box>
      }
    >
      <Box component='span' sx={{ display: 'inline-flex', alignItems: 'center', cursor: 'default' }}>
        <i className='ri-information-line' style={{ fontSize: size, opacity: 0.6 }} />
      </Box>
    </Tooltip>
  )
}

export type ConnectionTabId = 'general' | 'auth' | 'ssh' | 'siteRecovery' | 'migrations' | 'location' | 'logs'

function SectionTitle({ icon, title, optional, info }: { icon: string; title: string; optional: string; info: string }) {
  return (
    <Typography variant="subtitle2" sx={{ mb: 1, display: 'flex', alignItems: 'center', gap: 1 }}>
      <i className={icon} />
      {title}
      <Chip label={optional} size="small" variant="outlined" sx={{ ml: 1 }} />
      <InfoTooltip text={info} />
    </Typography>
  )
}

export default function ConnectionDialog({
  open,
  onClose,
  onSave,
  type,
  initialData,
  mode = 'create',
  migrationSourcesConfigured = false,
  initialTab,
}: ConnectionDialogProps) {
  const t = useTranslations()
  const [tab, setTab] = useState<ConnectionTabId>(initialTab ?? 'general')
  // Warm migration settings are Enterprise: hidden, never sent, on Community.
  const { hasFeature } = useLicense()
  const migrationAvailable = hasFeature(Features.VMWARE_MIGRATION)
  const theme = useTheme()
  const tooltipSlotProps = {
    tooltip: { sx: { bgcolor: 'background.paper', color: 'text.primary', border: `1px solid ${theme.palette.divider}`, boxShadow: 3, fontSize: '0.75rem' } },
    arrow: { sx: { color: 'background.paper' } },
  }
  const { isProvider } = useTenant()
  const tokenSetupCopy = useCopyToClipboard()
  const [form, setForm] = useState<ConnectionFormData>(defaultFormData)
  const [mspTenants, setMspTenants] = useState<{ id: string; name: string }[]>([])
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  // A save the server refused until the certificate is confirmed (roadmap#226).
  const [tlsPrompt, setTlsPrompt] = useState<{ view: TlsConfirmationView; form: ConnectionFormData; error: string | null } | null>(null)
  const [showSshKey, setShowSshKey] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [tokenId, setTokenId] = useState('')
  const [tokenSecret, setTokenSecret] = useState('')
  const [showTokenSecret, setShowTokenSecret] = useState(false)
  const [pbsFingerprint, setPbsFingerprint] = useState<string | null>(null)
  const [capturingFingerprint, setCapturingFingerprint] = useState(false)
  const [fingerprintError, setFingerprintError] = useState<string | null>(null)
  
  // Test SSH
  const [testingSSH, setTestingSSH] = useState(false)
  const [sshTestResult, setSshTestResult] = useState<{
    success: boolean
    nodes?: {
      node: string
      ip: string
      status: string
      error?: string
      // Sent by orchestrators that know per-node SSH overrides; absent on older ones.
      host?: string
      port?: number
      address_source?: 'override' | 'proxmox'
      // Set for a non-root account with sudo: what its sudoers file allows.
      sudoCheck?: SudoCheck
      // The host key the node presented, when it was refused (not confirmed yet, or changed).
      host_key?: SshHostKeyRefusal
    }[]
    // The orchestrator could not list its rules: only the frontend's were checked.
    sudoRulesPartial?: boolean
    // sudo switched on for root, which never uses it: nothing was checked.
    sudoSkipped?: 'root'
    error?: string
  } | null>(null)

  // Nodes that all answered the sudoers check alike are summed up in one line,
  // and a profile no node holds is a choice rather than a fault.
  // A backup server is checked against its own profile, a cluster against the others.
  const sudoScope = useMemo(() => sudoProfilesFor(type), [type])
  const sudoUniform = useMemo(() => uniformSudoCheck(sshTestResult?.nodes ?? [], sudoScope), [sshTestResult, sudoScope])
  const sudoAbsentEverywhere = useMemo(
    () => profilesAbsentEverywhere((sshTestResult?.nodes ?? []).flatMap(n => (n.sudoCheck ? [n.sudoCheck] : [])), sudoScope),
    [sshTestResult, sudoScope],
  )

  // Trust: confirm the host key one node presented, then re-run the test.
  // `trustingEndpoint` doubles as the "one at a time" lock, so a double click
  // cannot fire two confirmations.
  const [trustingEndpoint, setTrustingEndpoint] = useState<string | null>(null)
  const [trustErrors, setTrustErrors] = useState<Record<string, string>>({})

  // Reset form when dialog opens
  useEffect(() => {
    if (open) {
      setTab(initialTab ?? 'general')
      if (initialData) {
        // XCP-ng rows created before the direct-pool mode existed are XO connections,
        // so an absent subType means "xo".
        const editSubType = (initialData as any).subType || (type === 'xcpng' ? 'xo' : '')
        // Default user of the mode, used only when the stored one is unavailable.
        const defaultUser = type === 'xcpng'
          ? (editSubType === 'xapi' ? 'root' : 'admin@admin.net')
          : type === 'hyperv' ? 'Administrator' : type === 'nutanix' ? 'admin' : 'root'
        setForm({
          ...defaultFormData,
          ...initialData,
          behindProxy: initialData.behindProxy ?? false,
          // Ne pas pré-remplir les secrets en mode edit
          apiToken: '',
          sshKey: '',
          sshPassphrase: '',
          sshPassword: '',
          sshAuthMethod: initialData.sshAuthMethod || '',
          // The list payload hands back null when no replication network is set
          replicationNetwork: (initialData as any).replicationNetwork || '',
          cephExporterPort: Number.isInteger((initialData as any).cephExporterPort) ? (initialData as any).cephExporterPort : 9926,
          warmZeroRateLimitMBps: (initialData as any).warmZeroRateLimitMBps ? String((initialData as any).warmZeroRateLimitMBps) : '',
          ...(() => {
            const i = integritySettingsFromConnection(initialData as any)
            return { integrityCheckEnabled: i.enabled, integrityRegionCount: i.regionCount, integrityRegionSizeMiB: i.regionSizeMiB }
          })(),
          migrationMaxParallel: (initialData as any).migrationMaxParallel ?? MIGRATION_PARALLEL_DEFAULT,
          migrationMaxPerNode: (initialData as any).migrationMaxPerNode ?? MIGRATION_PER_NODE_DEFAULT,
          migrationMaxPerSourceHost: (initialData as any).migrationMaxPerSourceHost ?? MIGRATION_PER_SOURCE_HOST_DEFAULT,
          migrationSyncIntervalSec: (initialData as any).migrationSyncIntervalSec ?? SYNC_INTERVAL_DEFAULT_SEC,
          migrationCopyRateLimitPerHostMBps: (initialData as any).migrationCopyRateLimitPerHostMBps ?? 0,
          subType: editSubType,
          // External hypervisors keep "user:password" encrypted; the list payload
          // hands the user back as apiUser (never the password). Without it the
          // field would show the type default and saving would rewrite the real
          // user of the connection.
          vmwareUser: (initialData as any).apiUser || (initialData as any).vmwareUser || defaultUser,
          vmwareDatacenter: (initialData as any).vmwareDatacenter || '',
          hypervShareName: (initialData as any).hypervShareName || 'VMs',
          // Location: convert numbers to strings for text fields
          latitude: initialData.latitude != null ? String(initialData.latitude) : '',
          longitude: initialData.longitude != null ? String(initialData.longitude) : '',
          locationLabel: initialData.locationLabel || '',
          country: ((initialData as any).country || '').toString().toUpperCase(),
        })
      } else {
        setForm({
          ...defaultFormData,
          // A new PVE or PBS connection verifies the server certificate
          // (roadmap#226); the other hypervisors keep their former default.
          insecureTLS: type !== 'pve' && type !== 'pbs',
          // A new XCP-ng connection targets the pool directly (XAPI): it is the
          // only mode warm migration can use. XO stays available for edits and
          // for anyone who prefers going through Xen Orchestra.
          subType: type === 'xcpng' ? 'xapi' : '',
          vmwareUser: type === 'xcpng' ? 'root' : type === 'hyperv' ? 'Administrator' : type === 'nutanix' ? 'admin' : 'root',
        })
      }
      setError(null)
      setSshTestResult(null)
      setTokenId('')
      setTokenSecret('')
      setShowTokenSecret(false)
      setPbsFingerprint((initialData as any)?.fingerprint ?? null)
      setFingerprintError(null)
    }
  }, [open, initialData, initialTab])

  const handleChange = (field: keyof ConnectionFormData, value: any) => {
    setForm(prev => ({ ...prev, [field]: value }))
    setError(null)
  }

  // Provider-only owner selector (create mode, PVE/PBS): load the MSP tenants
  // the connection can be created for. Anyone else never sees the selector.
  // A provider user lacking admin.tenants gets a 403 here -> empty list ->
  // selector hidden (graceful: they keep the create-then-assign flow via a
  // tenants admin); picking an owner intentionally requires tenant visibility.
  useEffect(() => {
    if (!open || mode !== 'create' || !isProvider || (type !== 'pve' && type !== 'pbs')) return
    // A reply landing after the dialog closed or unmounted is dropped.
    const ctrl = new AbortController()
    fetch('/api/v1/tenants', { signal: ctrl.signal })
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        if (ctrl.signal.aborted) return
        const list = (data?.data || []).filter(
          (tn: any) => tn.operatingModel === 'msp' && tn.enabled !== false
        )
        setMspTenants(list.map((tn: any) => ({ id: tn.id, name: tn.name })))
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setMspTenants([])
      })
    return () => ctrl.abort()
  }, [open, mode, isProvider, type])

  // Reverse-geocode lat/lng → country (ISO-2) when user fills the GPS fields
  // and the country field is still empty. Debounced 800 ms so we don't hammer
  // Nominatim while the user is typing. The field stays editable — user can
  // override the auto-detected value at any time.
  useEffect(() => {
    if (!open) return
    const lat = Number.parseFloat(form.latitude)
    const lng = Number.parseFloat(form.longitude)
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return
    if (form.country) return
    const ctrl = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const url = `https://nominatim.openstreetmap.org/reverse?format=json&zoom=3&lat=${lat}&lon=${lng}`
        const r = await fetch(url, {
          signal: ctrl.signal,
          headers: { 'Accept-Language': 'en' },
        })
        if (!r.ok) return
        const j = await r.json()
        const code = String(j?.address?.country_code || '').toUpperCase()
        if (code.length === 2 && findCountry(code)) {
          setForm(prev => prev.country ? prev : { ...prev, country: code })
        }
      } catch {
        // Ignore — user keeps the empty field, can pick manually.
      }
    }, 800)
    return () => { clearTimeout(timer); ctrl.abort() }
  }, [open, form.latitude, form.longitude, form.country])

  const handleSshEnabledChange = (enabled: boolean) => {
    setForm(prev => ({
      ...prev,
      sshEnabled: enabled,
      // Reset SSH fields when disabled
      ...(enabled ? {} : {
        sshAuthMethod: '',
        sshKey: '',
        sshPassphrase: '',
        sshPassword: '',
      })
    }))
    setSshTestResult(null)
  }

  const handleSshAuthMethodChange = (method: 'key' | 'password' | '') => {
    setForm(prev => ({
      ...prev,
      sshAuthMethod: method,
      // Clear the other method's fields
      sshKey: method === 'key' ? prev.sshKey : '',
      sshPassphrase: method === 'key' ? prev.sshPassphrase : '',
      sshPassword: method === 'password' ? prev.sshPassword : '',
    }))
    setSshTestResult(null)
  }

  const handleCapturePbsFingerprint = async () => {
    if (!initialData?.id) return
    setCapturingFingerprint(true)
    setFingerprintError(null)
    try {
      const res = await fetch(
        `/api/v1/admin/pbs-connections/${encodeURIComponent(initialData.id)}/fingerprint`,
        { method: 'POST' },
      )
      const j = await res.json()
      if (!res.ok) {
        setFingerprintError(j.error || `HTTP ${res.status}`)
      } else {
        setPbsFingerprint(j.data?.fingerprint ?? null)
      }
    } catch (e: any) {
      setFingerprintError(e?.message || String(e))
    } finally {
      setCapturingFingerprint(false)
    }
  }

  const handleTestSSH = async () => {
    if (!initialData?.id) return

    setTestingSSH(true)
    setSshTestResult(null)

    // Send the current (possibly unsaved) form values so the user can test
    // before saving. The API merges these with any DB-stored credentials:
    // empty key/password/passphrase fields fall back to what's already
    // saved.
    const payload: Record<string, unknown> = {
      sshEnabled: form.sshEnabled,
      sshPort: form.sshPort,
      sshUser: form.sshUser,
      sshAuthMethod: form.sshAuthMethod,
      sshUseSudo: form.sshUseSudo,
    }

    if (form.sshKey.trim()) payload.sshKey = form.sshKey
    if (form.sshPassphrase) payload.sshPassphrase = form.sshPassphrase
    if (form.sshPassword) payload.sshPassword = form.sshPassword

    try {
      const res = await fetch(`/api/v1/connections/${initialData.id}/test-ssh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })

      const json = await res.json()

      if (res.ok) {
        setSshTestResult(json)
      } else {
        setSshTestResult({ success: false, error: json.error || 'Test failed' })
      }
    } catch (e: any) {
      setSshTestResult({ success: false, error: e.message || 'Connection error' })
    } finally {
      setTestingSSH(false)
    }
  }

  // Trust the host key a node presented, by its fingerprint, then re-run the
  // test so the row turns green on its own. A key that changed in between is
  // refused by the route, so the operator never trusts a key they did not see.
  const handleTrustHostKey = async (hostKey: SshHostKeyRefusal) => {
    if (trustingEndpoint) return

    setTrustingEndpoint(hostKey.endpoint)
    setTrustErrors(prev => {
      const next = { ...prev }

      delete next[hostKey.endpoint]

      return next
    })

    try {
      const res = await fetch('/api/v1/ssh/host-keys/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ host: hostKey.endpoint, fingerprint: hostKey.fingerprint }),
      })
      const json = await res.json().catch(() => ({}))

      if (!res.ok) {
        setTrustErrors(prev => ({ ...prev, [hostKey.endpoint]: json?.error || `HTTP ${res.status}` }))

        return
      }

      await handleTestSSH()
    } catch (e: any) {
      setTrustErrors(prev => ({ ...prev, [hostKey.endpoint]: e?.message || String(e) }))
    } finally {
      setTrustingEndpoint(null)
    }
  }

  const handleSave = async () => {
    // Validation
    if (!form.name.trim()) {
      setError(t('settings.errorNameRequired'))
      return
    }
    
    if (!form.baseUrl.trim()) {
      setError(t('settings.errorUrlRequired'))
      return
    }
    
    // Assemble API token from split fields if they were used (PVE/PBS only)
    if (!isExternalHypervisor && tokenId.trim() && tokenSecret.trim()) {
      const separator = type === 'pbs' ? ':' : '='
      form.apiToken = `${tokenId.trim()}${separator}${tokenSecret.trim()}`
    }

    if (!isExternalHypervisor && mode === 'create' && !form.apiToken.trim()) {
      setError(t('settings.errorTokenRequired'))
      return
    }

    // VMware / XCP-ng validation
    if (isExternalHypervisor) {
      if (mode === 'create' && !form.vmwarePassword) {
        setError(t('settings.errorPasswordRequired'))
        return
      }
    }

    // SSH Validation (PVE only)
    if (form.sshEnabled) {
      if (!form.sshAuthMethod) {
        setError(t('settings.errorSshAuthMethodRequired'))
        return
      }
      
      if (form.sshAuthMethod === 'key' && !form.sshKey.trim() && !initialData?.sshKeyConfigured) {
        setError(t('settings.errorSshKeyRequired'))
        return
      }
      
      if (form.sshAuthMethod === 'password' && !form.sshPassword.trim() && !initialData?.sshPassConfigured) {
        setError(t('settings.errorSshPasswordRequired'))
        return
      }

      const replicationNetwork = form.replicationNetwork.trim()
      if (replicationNetwork && !isValidCidr(replicationNetwork)) {
        setError(t('settings.errorReplicationNetworkInvalid'))
        return
      }
    }

    if (type === 'pve' && migrationAvailable && !isZeroRateLimitValid(form.warmZeroRateLimitMBps)) {
      setError(t('settings.warmZeroRateLimitInvalid', { max: ZERO_RATE_LIMIT_MAX_MBPS }))
      return
    }

    if (type === 'pve' && !(Number.isInteger(form.cephExporterPort) && form.cephExporterPort >= 1 && form.cephExporterPort <= 65535)) {
      setError(t('settings.errorCephExporterPortInvalid'))
      return
    }

    // Auto-append default port if not specified (PVE/PBS only, external hypervisors use 443)
    const defaultPort = isExternalHypervisor ? '443' : type === 'pbs' ? '8007' : '8006'
    let finalForm = { ...form }
    // For VMware, auto-prefix https://; for XCP-ng in XO mode, auto-prefix
    // http:// (XO often runs on HTTP). A pool master reached over XAPI only
    // answers on https, so that mode is prefixed and normalized to https.
    const xapiTarget = isXcpng && finalForm.subType === 'xapi'
    if (isExternalHypervisor && finalForm.baseUrl && !/^https?:\/\//.exec(finalForm.baseUrl)) {
      finalForm.baseUrl = isXcpng && !xapiTarget ? `http://${finalForm.baseUrl}` : `https://${finalForm.baseUrl}`
    }
    if (xapiTarget && finalForm.baseUrl) {
      finalForm.baseUrl = finalForm.baseUrl.replace(/^http:\/\//i, 'https://')
    }
    // Hyper-V: strip https:// prefix since we store just the hostname for virt-v2v
    if (isHyperv && finalForm.baseUrl) {
      finalForm.baseUrl = finalForm.baseUrl.replace(/^https?:\/\//, '')
    }
    // Nutanix: auto-append :9440 if no port specified
    if (isNutanix && finalForm.baseUrl && !/:\d+/.exec(finalForm.baseUrl.replace(/^https?:\/\//, ''))) {
      try {
        const url = new URL(finalForm.baseUrl)
        url.port = '9440'
        finalForm.baseUrl = url.toString().replace(/\/$/, '')
      } catch {
        finalForm.baseUrl = finalForm.baseUrl.replace(/\/$/, '') + ':9440'
      }
    }
    // Check if user explicitly specified a port in the raw input (e.g. :443, :8006)
    const userSpecifiedPort = finalForm.baseUrl && /:\d+/.test(finalForm.baseUrl.replace(/^https?:\/\//, ''))
    try {
      const url = new URL(finalForm.baseUrl)
      if (!url.port && !isExternalHypervisor && !userSpecifiedPort) {
        url.port = defaultPort
        finalForm.baseUrl = url.toString().replace(/\/$/, '')
      }
    } catch {
      if (finalForm.baseUrl && !/:\d+/.exec(finalForm.baseUrl) && !isExternalHypervisor) {
        finalForm.baseUrl = finalForm.baseUrl.replace(/\/$/, '') + ':' + defaultPort
      }
    }

    setSaving(true)
    setError(null)

    try {
      await onSave(finalForm)
      onClose()
    } catch (e: any) {
      if (e?.body?.code === 'tls_confirmation_required' && e.body.tls) {
        setTlsPrompt({ view: e.body.tls, form: finalForm, error: null })
      } else {
        setError(secretRetypeText(e?.body, t) || e.message || 'Error saving connection')
      }
    } finally {
      setSaving(false)
    }
  }

  const confirmTls = async (fingerprint: string | null) => {
    if (!tlsPrompt || !fingerprint) return
    setSaving(true)
    try {
      await onSave({ ...tlsPrompt.form, tlsConfirmFingerprint: fingerprint })
      setTlsPrompt(null)
      onClose()
    } catch (e: any) {
      if (e?.body?.code === 'tls_confirmation_required' && e.body.tls) {
        // The certificate changed between the two attempts: show the new one.
        setTlsPrompt({ view: e.body.tls, form: tlsPrompt.form, error: t('connectionTls.changedMeanwhile') })
      } else {
        setTlsPrompt({ ...tlsPrompt, error: e?.message || 'Error saving connection' })
      }
    } finally {
      setSaving(false)
    }
  }

  const isPbs = type === 'pbs'
  const isVmware = type === 'vmware'
  const isXcpng = type === 'xcpng'
  const isHyperv = type === 'hyperv'
  const isNutanix = type === 'nutanix'
  const isExternalHypervisor = isVmware || isXcpng || isHyperv || isNutanix
  const port = isExternalHypervisor ? '443' : isPbs ? '8007' : '8006'
  const isEdit = mode === 'edit'
  // XCP-ng connection mode: through Xen Orchestra (legacy) or straight to the
  // pool master over XAPI. Everything XCP-ng-specific below reads these.
  const isXcpngXo = isXcpng && form.subType === 'xo'

  // Tabs shown for this connection type; the SSH condition is the one the SSH
  // section always had (PVE and standalone ESXi), plus a backup server, whose
  // updates are installed over SSH.
 // Migration settings of a target cluster: Enterprise, PVE, and only once a
  // source hypervisor exists to migrate from.
  // A VMware source gets the tab too, for its per-host limit of bulk
  // migrations (ui#1332).
  // XCP-ng has one migration setting, the sync interval of a warm hold.
  // An XCP-ng pool reached through Xen Orchestra only migrates offline: it has
  // no warm hold, so nothing to set here.
  const showMigrationsTab = migrationAvailable && ((type === 'pve' && migrationSourcesConfigured) || isVmware || (isXcpng && !isXcpngXo))
  const showSshTab = !isXcpng && !isHyperv && !isNutanix && !(isVmware && form.subType === 'vcenter')
  // Site Recovery is Enterprise (ceph_replication): hidden without it; the
  // replication network already stored is sent back unchanged.
  const showSiteRecoveryTab = type === 'pve' && hasFeature(Features.CEPH_REPLICATION)
  // How the firewall logs of the cluster reach the micro-segmentation: a
  // setting of an existing Proxmox VE cluster (its nodes are what the
  // forwarders are installed on), under the micro-segmentation licence.
  const logsConnectionId = type === 'pve' && isEdit && hasFeature(Features.MICROSEGMENTATION) ? initialData?.id : undefined
  const visibleTabs: { id: ConnectionTabId; label: string; icon: string }[] = [
    { id: 'general', label: t('settings.connectionTabGeneral'), icon: 'ri-settings-3-line' },
    { id: 'auth', label: t('settings.connectionTabAuth'), icon: 'ri-key-2-line' },
    ...(showSshTab ? [{ id: 'ssh' as const, label: t('settings.connectionTabSsh'), icon: 'ri-terminal-line' }] : []),
    ...(showSiteRecoveryTab ? [{ id: 'siteRecovery' as const, label: t('settings.siteRecovery'), icon: 'ri-refresh-line' }] : []),
    ...(showMigrationsTab ? [{ id: 'migrations' as const, label: t('settings.connectionTabMigrations'), icon: 'ri-exchange-line' }] : []),
    ...(!isExternalHypervisor ? [{ id: 'location' as const, label: t('settings.location'), icon: 'ri-map-pin-line' }] : []),
    ...(logsConnectionId ? [{ id: 'logs' as const, label: t('settings.connectionTabLogs'), icon: 'ri-file-list-3-line' }] : []),
  ]
  // A tab that no longer applies (e.g. ESXi switched to vCenter) falls back to General.
  const currentTab: ConnectionTabId = visibleTabs.some(tb => tb.id === tab) ? tab : 'general'
  const zeroRateValue = Number(form.warmZeroRateLimitMBps) || 0

  return (
    <Dialog open={open} onClose={onClose} maxWidth="md" fullWidth>
      <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        {isNutanix ? (
          <><img src="/images/nutanix-logo.svg" alt="" width={20} height={20} /> {isEdit ? 'Edit Nutanix Connection' : 'Add Nutanix Connection'}</>
        ) : isHyperv ? (
          <><i className="ri-microsoft-line" style={{ color: '#0078d4' }} /> {isEdit ? 'Edit Hyper-V Server' : 'Add Hyper-V Server'}</>
        ) : isXcpng ? (
          <><img src="/images/xcpng-logo.svg" alt="" width={20} height={20} /> {isEdit ? t('settings.editXcpngServer') : t('settings.addXcpngServer')}</>
        ) : isVmware ? (
          <><i className="ri-cloud-line" style={{ color: '#638C1C' }} /> {isEdit ? t('settings.editVmwareServer') : t('settings.addVmwareServer')}</>
        ) : isPbs ? (
          <><i className="ri-hard-drive-2-line" /> {isEdit ? t('settings.editPbsServer') : t('settings.addPbsServer')}</>
        ) : (
          <><i className="ri-server-line" /> {isEdit ? t('settings.editPveServer') : t('settings.addPveServer')}</>
        )}
      </DialogTitle>
      
      {/* One tab per section: the dialog had grown into one long scroll. Every
          panel stays mounted (only hidden) so the form state, the validation
          and the save are unchanged by the tab the operator is on. */}
      <Tabs
        value={currentTab}
        onChange={(_e, v) => setTab(v)}
        // Every tab visible at once, no scroll arrows: equal widths across the
        // (md) dialog, compact padding so six labels fit. A seventh tab (Logs)
        // leaves 124 px each, less than "Authentifizierung" and its icon need:
        // the tabs then take their own width, which fits in the six locales
        // (measured), and scroll if a longer label ever does not.
        variant={visibleTabs.length > 6 ? 'scrollable' : 'fullWidth'}
        scrollButtons="auto"
        sx={{ px: 2, borderBottom: 1, borderColor: 'divider' }}
      >
        {visibleTabs.map(tb => (
          <Tab key={tb.id} value={tb.id} label={tb.label} icon={<i className={tb.icon} />} iconPosition="start" sx={{ minHeight: 48, minWidth: 0, px: visibleTabs.length > 6 ? 2 : 1, textTransform: 'none', whiteSpace: 'nowrap', '& .MuiTab-icon': { flexShrink: 0 } }} data-testid={`connection-tab-${tb.id}`} />
        ))}
      </Tabs>

      <DialogContent>
        {error && (
          <Alert severity="error" sx={{ mb: 2, mt: 1 }}>
            {error}
          </Alert>
        )}

        <Box role="tabpanel" hidden={currentTab !== 'general'} sx={{ pt: 1 }}>

        {(isXcpngXo || isVmware) && (
          <Alert severity="info" sx={{ mb: 2 }}>
            {isXcpngXo
              ? t.rich('settings.xcpngPortInfo', { b: (chunks: any) => <b>{chunks}</b> })
              : t.rich('settings.vmwarePortInfo', { b: (chunks: any) => <b>{chunks}</b> })
            }
          </Alert>
        )}

        {isHyperv && (
          <Alert severity="info" sx={{ mb: 2 }}>
            Run these commands in PowerShell as Administrator on the Hyper-V server:
            <Box component="pre" sx={{ mt: 1, mb: 0, p: 1, bgcolor: 'action.hover', borderRadius: 1, fontSize: 11, overflow: 'auto', whiteSpace: 'pre-wrap' }}>
              {`# Enable WinRM remote management\nEnable-PSRemoting -Force\nSet-Item -Path WSMan:\\localhost\\Service\\Auth\\Basic -Value $true\nSet-Item -Path WSMan:\\localhost\\Service\\AllowUnencrypted -Value $true\n\n# Share the VM disks folder (works in any language)\n$everyone = New-Object Security.Principal.SecurityIdentifier("S-1-1-0")\n$account = $everyone.Translate([Security.Principal.NTAccount]).Value\nNew-SmbShare -Name "${form.hypervShareName || 'VMs'}" -Path "C:\\Path\\To\\Your\\VMs" -FullAccess $account`}
            </Box>
          </Alert>
        )}

        {isNutanix && (
          <Alert severity="info" sx={{ mb: 2 }}>
            Nutanix Prism Central hostname or IP (port 9440). Disks will be exported as images and converted via virt-v2v with automatic virtio driver injection.
          </Alert>
        )}

        {isVmware && (
          <>
            <ToggleButtonGroup
              value={form.subType}
              exclusive
              size="small"
              onChange={(_e, value) => {
                if (value !== null) {
                  handleChange('subType', value)
                  // Adjust defaults based on sub-type
                  if (value === 'vcenter') {
                    if (form.vmwareUser === 'root') {
                      handleChange('vmwareUser', 'administrator@vsphere.local')
                    }
                    // Disable SSH for vCenter
                    handleSshEnabledChange(false)
                  } else if (value === 'esxi') {
                    if (form.vmwareUser === 'administrator@vsphere.local') {
                      handleChange('vmwareUser', 'root')
                    }
                  }
                }
              }}
              sx={{ mt: 1, mb: 1, width: '100%' }}
            >
              <ToggleButton value="esxi" sx={{ flex: 1, gap: 1 }}>
                <i className="ri-server-line" />{' '}
                ESXi (Direct)
              </ToggleButton>
              <ToggleButton value="vcenter" sx={{ flex: 1, gap: 1 }}>
                <i className="ri-cloud-line" />{' '}
                vCenter
              </ToggleButton>
            </ToggleButtonGroup>
            {/*
              vSAN advisory: VMDK descriptors on vSAN reference data objects via
              vsan:// URIs that only ESXi's internal vSAN filesystem layer can
              resolve. The ESXi-direct path (SSHFS + qemu-img) reads descriptors
              from outside the ESXi and therefore can't follow vsan://, so it
              silently fails at disk conversion. Migrations via vCenter use the
              NFC (HttpNfcLease) API which goes through ESXi internally and is
              vSAN-aware (same path ovftool takes). We surface the requirement
              up-front here so users don't discover it after a failed migration.
              i18n: <strong> and <code> tags in the message are interpreted by
              next-intl's t.rich() via the chunks callbacks below.
            */}
            <Alert severity="info" icon={<i className="ri-information-line" />} sx={{ mb: 2, mt: 0.5 }}>
              <Typography variant="body2" sx={{ fontWeight: 600, mb: 0.5 }}>
                {t('settings.vmwareSubtypeNoticeTitle')}
              </Typography>
              <Typography variant="body2" sx={{ mb: 0.5 }}>
                {t.rich('settings.vmwareSubtypeNoticeEsxi', {
                  strong: (chunks: any) => <strong>{chunks}</strong>,
                })}
              </Typography>
              <Typography variant="body2" sx={{ mb: 0.5 }}>
                {t.rich('settings.vmwareSubtypeNoticeVcenter', {
                  strong: (chunks: any) => <strong>{chunks}</strong>,
                  code: (chunks: any) => <code>{chunks}</code>,
                })}
              </Typography>
              <Typography variant="body2">
                {t.rich('settings.vmwareSubtypeNoticeVsan', {
                  strong: (chunks: any) => <strong>{chunks}</strong>,
                })}
              </Typography>
            </Alert>
          </>
        )}

        {isXcpng && (
          <FormControl fullWidth sx={{ mt: 1 }}>
            <InputLabel id='xcpng-mode-label'>{t('settings.xcpngModeLabel')}</InputLabel>
            <Select
              labelId='xcpng-mode-label'
              label={t('settings.xcpngModeLabel')}
              value={form.subType || 'xapi'}
              renderValue={value => (value === 'xo' ? t('settings.xcpngModeXo') : t('settings.xcpngModeXapi'))}
              onChange={e => {
                const value = String(e.target.value)
                handleChange('subType', value)
                // Carry the default user of the mode the field was left on.
                if (value === 'xapi' && form.vmwareUser === 'admin@admin.net') handleChange('vmwareUser', 'root')
                if (value === 'xo' && form.vmwareUser === 'root') handleChange('vmwareUser', 'admin@admin.net')
              }}
            >
              <MenuItem value='xapi'>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%' }}>
                  <span>{t('settings.xcpngModeXapi')}</span>
                  <Box sx={{ display: 'flex', gap: 0.5, ml: 'auto' }}>
                    <Chip size='small' variant='outlined' label={t('settings.migrationBadgeOffline')} />
                    <Chip size='small' color='success' variant='outlined' label={t('settings.migrationBadgeWarm')} />
                  </Box>
                </Box>
              </MenuItem>
              <MenuItem value='xo'>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%' }}>
                  <span>{t('settings.xcpngModeXo')}</span>
                  <Box sx={{ display: 'flex', gap: 0.5, ml: 'auto' }}>
                    <Chip size='small' variant='outlined' label={t('settings.migrationBadgeOffline')} />
                  </Box>
                </Box>
              </MenuItem>
            </Select>
            <FormHelperText>{t('settings.xcpngModeHelper')}</FormHelperText>
          </FormControl>
        )}

        <TextField
          fullWidth
          label={t('settings.connectionNameLabel')}
          value={form.name}
          onChange={e => handleChange('name', e.target.value)}
          sx={{ mt: 1 }}
          required
        />

        {mode === 'create' && isProvider && (type === 'pve' || type === 'pbs') && mspTenants.length > 0 && (
          <FormControl fullWidth sx={{ mt: 2 }}>
            <InputLabel id='conn-owner-tenant-label'>
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                {t('settings.connOwnerTenantLabel')}
                <InfoTooltip text={t('settings.connOwnerHelper')} />
              </Box>
            </InputLabel>
            <Select
              labelId='conn-owner-tenant-label'
              label={
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                  {t('settings.connOwnerTenantLabel')}
                  <i className='ri-information-line' style={{ fontSize: 14, opacity: 0.6 }} />
                </Box>
              }
              value={form.ownerTenantId || 'default'}
              onChange={e => handleChange('ownerTenantId', e.target.value === 'default' ? '' : e.target.value)}
              renderValue={value => {
                const isPool = !value || value === 'default'
                const label = isPool
                  ? t('settings.connOwnerPool')
                  : (mspTenants.find(tn => tn.id === value)?.name ?? value)
                return (
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                    <i className={isPool ? 'ri-stack-line' : 'ri-building-line'} style={{ fontSize: 16, opacity: 0.7 }} />
                    {label}
                  </Box>
                )
              }}
            >
              <MenuItem value='default'>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  <i className='ri-stack-line' style={{ fontSize: 16, opacity: 0.7 }} />
                  {t('settings.connOwnerPool')}
                </Box>
              </MenuItem>
              {mspTenants.map(tn => (
                <MenuItem key={tn.id} value={tn.id}>
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                    <i className='ri-building-line' style={{ fontSize: 16, opacity: 0.7 }} />
                    {tn.name}
                  </Box>
                </MenuItem>
              ))}
            </Select>
          </FormControl>
        )}

        <TextField
          fullWidth
          label={isExternalHypervisor
            ? (isNutanix
              ? 'Prism Central URL'
              : isHyperv
              ? 'Hyper-V Host'
              : isXcpng
              ? (isXcpngXo ? t('settings.xcpngHostLabel') : t('settings.xcpngMasterLabel'))
              : (form.subType === 'vcenter' ? 'vCenter URL' : t('settings.esxiHostLabel')))
            : t('settings.baseUrlLabel', { port })
          }
          value={form.baseUrl}
          onChange={e => handleChange('baseUrl', e.target.value)}
          placeholder={isNutanix ? 'prism-central.example.com' : isHyperv ? 'hyperv-host.local' : isXcpng ? (isXcpngXo ? 'https://xo.example.com' : 'xcp-pool-master.example.com') : isVmware ? (form.subType === 'vcenter' ? 'vcenter.example.com' : 'esxi-host.example.com') : t('settings.baseUrlPlaceholder', { port })}
          helperText={isNutanix ? 'Nutanix Prism Central hostname or IP (port 9440)' : isHyperv ? 'Hyper-V server hostname or IP' : isXcpng ? (isXcpngXo ? t('settings.xcpngHostHelper') : t('settings.xcpngMasterHelper')) : isVmware ? (form.subType === 'vcenter' ? 'vCenter server hostname or IP' : t('settings.esxiHostHelper')) : undefined}
          sx={{ mt: 2 }}
          required
        />

        {isVmware && form.subType === 'vcenter' && (
          <TextField
            fullWidth
            label="Datacenter"
            value={form.vmwareDatacenter}
            onChange={e => handleChange('vmwareDatacenter', e.target.value)}
            placeholder="Datacenter1"
            helperText="vCenter datacenter name"
            sx={{ mt: 2 }}
          />
        )}

        <FormControlLabel
          sx={{ mt: 2 }}
          control={
            <Switch
              checked={form.insecureTLS}
              onChange={e => handleChange('insecureTLS', e.target.checked)}
            />
          }
          label={t('settings.ignoreTlsErrors')}
        />

        {!isExternalHypervisor && (
          <FormControlLabel
            sx={{ mt: 1 }}
            control={
              <Switch
                checked={form.behindProxy}
                onChange={e => handleChange('behindProxy', e.target.checked)}
              />
            }
            label={
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                <Typography variant="body2">{t('settings.behindProxy')}</Typography>
                <InfoTooltip text={t('settings.behindProxyHelper')} />
              </Box>
            }
          />
        )}

        {type === 'pve' && (
          <Box sx={{ mt: 2 }}>
            <NumericTextField
              label={t('settings.cephExporterPort')}
              type="number"
              value={form.cephExporterPort}
              onChange={port => handleChange('cephExporterPort', port)}
              fallback={9926}
              min={1}
              max={65535}
              sx={{ width: 200 }}
              slotProps={{ input: {
                inputProps: { min: 1, max: 65535 },
                endAdornment: <InfoTooltip text={t('settings.cephExporterPortHelper')} />,
              } }}
              data-testid="connection-ceph-exporter-port"
            />
          </Box>
        )}

        </Box>

        <Box role="tabpanel" hidden={currentTab !== 'auth'} sx={{ pt: 1 }}>
        {/* Section: Authentication */}
        <Typography variant="subtitle2" sx={{ mb: 1, display: 'flex', alignItems: 'center', gap: 1 }}>
          <i className="ri-key-2-line" />
          {isExternalHypervisor ? (isNutanix ? 'Prism Central Authentication' : isHyperv ? 'Hyper-V Authentication' : isXcpng ? t('settings.xcpngAuthentication') : t('settings.vmwareAuthentication')) : t('settings.apiAuthentication')}
        </Typography>

        {isExternalHypervisor ? (
          <>
            <TextField
              fullWidth
              label={isNutanix ? 'Username' : isHyperv ? 'Username' : isXcpng ? (isXcpngXo ? t('settings.xcpngUsername') : t('settings.xapiUsername')) : t('settings.vmwareUsername')}
              value={form.vmwareUser}
              onChange={e => handleChange('vmwareUser', e.target.value)}
              placeholder={isNutanix ? 'admin' : isHyperv ? 'Administrator' : isXcpng ? (isXcpngXo ? 'admin@admin.net' : 'root') : (form.subType === 'vcenter' ? 'administrator@vsphere.local' : 'root')}
              sx={{ mt: 1 }}
              required
            />
            <TextField
              fullWidth
              label={isHyperv ? 'Password' : isXcpng ? (isXcpngXo ? t('settings.xcpngPasswordLabel') : t('settings.xapiPasswordLabel')) : t('settings.vmwarePasswordLabel')}
              value={form.vmwarePassword}
              onChange={e => handleChange('vmwarePassword', e.target.value)}
              type={showPassword ? 'text' : 'password'}
              helperText={isEdit ? t('settings.vmwarePasswordHelperEdit') : (isHyperv ? 'Hyper-V administrator password' : isNutanix ? 'Nutanix Prism password' : isXcpng ? (isXcpngXo ? t('settings.xcpngPasswordHelper') : t('settings.xapiPasswordHelper')) : t('settings.vmwarePasswordHelper'))}
              sx={{ mt: 1.5 }}
              required={!isEdit}
              slotProps={{
                input: {
                  endAdornment: (
                    <InputAdornment position="end">
                      <IconButton size="small" onClick={() => setShowPassword(!showPassword)} edge="end">
                        <i className={showPassword ? 'ri-eye-off-line' : 'ri-eye-line'} />
                      </IconButton>
                    </InputAdornment>
                  )
                }
              }}
            />
            {isHyperv && (
              <TextField
                fullWidth
                size="small"
                label="SMB Share Name"
                value={form.hypervShareName}
                onChange={e => setForm(f => ({ ...f, hypervShareName: e.target.value }))}
                placeholder="VMs"
                helperText="Name of the shared folder on the Hyper-V server containing VHDX files (New-SmbShare -Name 'VMs' -Path 'D:\VMs')"
                sx={{ mt: 1.5 }}
              />
            )}
          </>
        ) : (
          <>
            <TextField
              fullWidth
              label={t('settings.apiTokenId')}
              value={tokenId}
              onChange={e => setTokenId(e.target.value)}
              placeholder={t('settings.apiTokenIdHelper')}
              helperText={isEdit ? t('settings.apiTokenHelperEdit') : undefined}
              sx={{ mt: 1 }}
              required={!isEdit}
            />
            <TextField
              fullWidth
              label={t('settings.apiTokenSecret')}
              value={tokenSecret}
              onChange={e => setTokenSecret(e.target.value)}
              type={showTokenSecret ? 'text' : 'password'}
              placeholder={t('settings.apiTokenSecretHelper')}
              helperText={isEdit ? t('settings.apiTokenHelperEdit') : undefined}
              sx={{ mt: 1.5 }}
              required={!isEdit}
              slotProps={{
                input: {
                  endAdornment: (
                    <InputAdornment position="end">
                      <IconButton size="small" onClick={() => setShowTokenSecret(!showTokenSecret)} edge="end">
                        <i className={showTokenSecret ? 'ri-eye-off-line' : 'ri-eye-line'} />
                      </IconButton>
                    </InputAdornment>
                  )
                }
              }}
            />

            {isPbs && isEdit && initialData?.id && (
              <Box sx={{ mt: 2, p: 1.5, border: '1px solid', borderColor: 'divider', borderRadius: 1 }}>
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 1 }}>
                  <i className="ri-fingerprint-line" style={{ fontSize: 16, opacity: 0.7 }} />
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>TLS fingerprint (SHA256)</Typography>
                  <Tooltip
                    arrow
                    slotProps={tooltipSlotProps}
                    title={
                      <Box sx={{ p: 1 }}>
                        <Typography variant='caption' sx={{ display: 'block' }}>
                          Required for PVE to trust this PBS when ProxCenter injects a pbs: storage. Click Capture to fetch from the server&apos;s TLS handshake.
                        </Typography>
                      </Box>
                    }
                  >
                    <Box component='span' sx={{ display: 'inline-flex', alignItems: 'center', cursor: 'default' }}>
                      <i className='ri-information-line' style={{ fontSize: 14, opacity: 0.6 }} />
                    </Box>
                  </Tooltip>
                </Box>
                {pbsFingerprint ? (
                  <Typography
                    variant="body2"
                    sx={{ fontFamily: '"JetBrains Mono", monospace', fontSize: 11, wordBreak: 'break-all', mb: 1 }}
                  >
                    {pbsFingerprint}
                  </Typography>
                ) : (
                  <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', mb: 1 }}>
                    Not captured yet.
                  </Typography>
                )}
                {fingerprintError && (
                  <Typography variant="caption" color="error" sx={{ display: 'block', mb: 1 }}>
                    {fingerprintError}
                  </Typography>
                )}
                <Button
                  size="small"
                  variant="outlined"
                  onClick={handleCapturePbsFingerprint}
                  disabled={capturingFingerprint}
                  startIcon={<i className="ri-refresh-line" />}
                >
                  {capturingFingerprint ? '…' : pbsFingerprint ? 'Re-capture' : 'Capture fingerprint'}
                </Button>
              </Box>
            )}

            <Accordion
              disableGutters
              elevation={0}
              sx={{
                mt: 2,
                border: '1px solid',
                borderColor: 'info.main',
                borderRadius: '8px !important',
                '&::before': { display: 'none' },
                bgcolor: 'transparent',
              }}
            >
              <AccordionSummary
                expandIcon={<i className="ri-arrow-down-s-line" style={{ fontSize: 18 }} />}
                sx={{ minHeight: 40, '& .MuiAccordionSummary-content': { my: 0.5 } }}
              >
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  <i className="ri-terminal-line" style={{ fontSize: 16, opacity: 0.7 }} />
                  <Typography variant="body2" sx={{ fontWeight: 600 }}>
                    {t('settings.tokenSetupGuide')}
                  </Typography>
                </Box>
              </AccordionSummary>
              <AccordionDetails sx={{ pt: 0, pb: 1.5 }}>
                <Typography variant="caption" sx={{ display: 'block', mb: 1, opacity: 0.7 }}>
                  {isPbs ? t('settings.pbsTokenSetupDesc') : t('settings.pveTokenSetupDesc')}
                </Typography>
                <Box
                  component="pre"
                  sx={{
                    bgcolor: 'grey.900',
                    color: 'grey.100',
                    p: 1.5,
                    borderRadius: 1,
                    fontSize: '0.75rem',
                    fontFamily: '"JetBrains Mono", monospace',
                    overflow: 'auto',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-all',
                    position: 'relative',
                    m: 0,
                  }}
                >
                  <Tooltip
                    arrow
                    slotProps={tooltipSlotProps}
                    title={tokenSetupCopy.copied ? t('common.copied') : t('common.copy')}
                  >
                    <IconButton
                      size="small"
                      onClick={() => {
                        const text = isPbs
                          ? `proxmox-backup-manager user create proxcenter@pbs --comment "ProxCenter service account"\nproxmox-backup-manager user generate-token proxcenter@pbs proxcenter\nproxmox-backup-manager acl update / Admin --auth-id proxcenter@pbs\nproxmox-backup-manager acl update / Admin --auth-id 'proxcenter@pbs!proxcenter'`
                          : `pveum user add proxcenter@pve --comment "ProxCenter service account"\npveum user token add proxcenter@pve proxcenter-token --privsep=0\npveum aclmod / -user proxcenter@pve -role PVEAdmin\npveum role add ProxCenter -privs "Sys.Modify,Sys.PowerMgmt,Sys.Incoming"\npveum aclmod / -user proxcenter@pve -role ProxCenter`
                        void tokenSetupCopy.copy(text)
                      }}
                      sx={{
                        position: 'absolute',
                        top: 4,
                        right: 4,
                        color: 'grey.400',
                        '&:hover': { color: 'grey.100' },
                      }}
                    >
                      <i className={tokenSetupCopy.copied ? 'ri-check-line' : 'ri-file-copy-line'} style={{ fontSize: 14 }} />
                    </IconButton>
                  </Tooltip>
                  {isPbs ? (
                    <>
                      <Box component="span" sx={{ color: 'grey.500' }}># {t('settings.pbsStep1')}</Box>{'\n'}
                      proxmox-backup-manager user create proxcenter@pbs \{'\n'}
                      {'  '}--comment &quot;ProxCenter service account&quot;{'\n\n'}
                      <Box component="span" sx={{ color: 'grey.500' }}># {t('settings.pbsStep2')}</Box>{'\n'}
                      proxmox-backup-manager user generate-token \{'\n'}
                      {'  '}proxcenter@pbs proxcenter{'\n\n'}
                      <Box component="span" sx={{ color: 'grey.500' }}># {t('settings.pbsStep3')}</Box>{'\n'}
                      <Box component="span" sx={{ color: 'grey.500' }}># ({t('settings.pbsStep3Hint')})</Box>{'\n'}
                      proxmox-backup-manager acl update / Admin \{'\n'}
                      {'  '}--auth-id proxcenter@pbs{'\n'}
                      proxmox-backup-manager acl update / Admin \{'\n'}
                      {'  '}--auth-id &apos;proxcenter@pbs!proxcenter&apos;
                    </>
                  ) : (
                    <>
                      <Box component="span" sx={{ color: 'grey.500' }}># {t('settings.pveStep1')}</Box>{'\n'}
                      pveum user add proxcenter@pve \{'\n'}
                      {'  '}--comment &quot;ProxCenter service account&quot;{'\n\n'}
                      <Box component="span" sx={{ color: 'grey.500' }}># {t('settings.pveStep2')}</Box>{'\n'}
                      pveum user token add proxcenter@pve proxcenter-token \{'\n'}
                      {'  '}--privsep=0{'\n\n'}
                      <Box component="span" sx={{ color: 'grey.500' }}># {t('settings.pveStep3')}</Box>{'\n'}
                      pveum aclmod / -user proxcenter@pve -role PVEAdmin{'\n\n'}
                      <Box component="span" sx={{ color: 'grey.500' }}># {t('settings.pveStep4')}</Box>{'\n'}
                      pveum role add ProxCenter -privs &quot;Sys.Modify,Sys.PowerMgmt,Sys.Incoming&quot;{'\n'}
                      pveum aclmod / -user proxcenter@pve -role ProxCenter
                    </>
                  )}
                </Box>
                {isPbs && (
                  <Typography variant="caption" sx={{ display: 'block', mt: 1, opacity: 0.7 }}>
                    {t('settings.pbsSetupAdminNote')}
                  </Typography>
                )}
              </AccordionDetails>
            </Accordion>
          </>
        )}

        </Box>

        <Box role="tabpanel" hidden={currentTab !== 'ssh'} sx={{ pt: 1 }}>
        {showSshTab && (
          <>

        {/* Section: SSH access (PVE + VMware/ESXi) */}
        <SectionTitle icon="ri-terminal-line" title={t('settings.sshAccess')} optional={t('common.optional')} info={t(isPbs ? 'settings.sshInfoPbs' : 'settings.sshInfo')} />

        <FormControlLabel
          control={
            <Switch
              checked={form.sshEnabled}
              onChange={e => handleSshEnabledChange(e.target.checked)}
            />
          }
          label={t('settings.enableSshAccess')}
        />

        <Collapse in={form.sshEnabled}>
          <Box sx={{ mt: 2, pl: 2, borderLeft: '2px solid', borderColor: 'divider' }}>
            <Box sx={{ display: 'flex', gap: 2 }}>
              <NumericTextField
                label={t('settings.sshPort')}
                type="number"
                value={form.sshPort}
                onChange={port => handleChange('sshPort', port)}
                fallback={22}
                min={1}
                max={65535}
                sx={{ width: 120 }}
                slotProps={{ input: {
                  inputProps: { min: 1, max: 65535 }
                } }}
              />
              
              <TextField
                label={t('settings.sshUser')}
                value={form.sshUser}
                onChange={e => handleChange('sshUser', e.target.value)}
                sx={{ flex: 1 }}
                placeholder="root"
              />
            </Box>
            {(type === 'pve' || type === 'pbs') && (form.sshUser || 'root').trim() === 'root' && (
              <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', mt: 0.75 }}>
                {t('settings.sshRootRecommendRestricted')}{' '}
                <MuiLink component={Link} href="/settings?tab=ssh-commands" underline="hover">{t('settings.sshRootRecommendRestrictedLink')}</MuiLink>
              </Typography>
            )}

            <FormControl fullWidth sx={{ mt: 2 }}>
              <InputLabel>{t('settings.sshAuthMethod')}</InputLabel>
              <Select
                value={form.sshAuthMethod}
                onChange={e => handleSshAuthMethodChange(e.target.value as 'key' | 'password' | '')}
                label={t('settings.sshAuthMethod')}
              >
                <MenuItem value="key">
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                    <i className="ri-key-line" />
                    {t('settings.sshPrivateKey')}
                  </Box>
                </MenuItem>
                <MenuItem value="password">
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                    <i className="ri-lock-password-line" />
                    {t('settings.sshPasswordAuth')}
                  </Box>
                </MenuItem>
              </Select>
            </FormControl>

            {/* SSH Key fields */}
            <Collapse in={form.sshAuthMethod === 'key'}>
              <Box sx={{ mt: 2 }}>
                <TextField
                  fullWidth
                  label={t('settings.sshPrivateKey')}
                  value={form.sshKey}
                  onChange={e => handleChange('sshKey', e.target.value)}
                  multiline
                  rows={4}
                  placeholder="-----BEGIN OPENSSH PRIVATE KEY-----&#10;...&#10;-----END OPENSSH PRIVATE KEY-----"
                  helperText={
                    initialData?.sshKeyConfigured 
                      ? t('settings.sshKeyConfiguredHint')
                      : t('settings.sshKeyHint')
                  }
                  slotProps={{ input: {
                    sx: { fontFamily: 'monospace', fontSize: '0.85rem' },
                    endAdornment: (
                      <InputAdornment position="end" sx={{ alignSelf: 'flex-start', mt: 1 }}>
                        <Tooltip title={showSshKey ? t('common.hide') : t('common.show')}>
                          <IconButton onClick={() => setShowSshKey(!showSshKey)} size="small">
                            <i className={showSshKey ? "ri-eye-off-line" : "ri-eye-line"} />
                          </IconButton>
                        </Tooltip>
                      </InputAdornment>
                    )
                  } }}
                  type={showSshKey ? 'text' : 'password'}
                />
                
                <TextField
                  fullWidth
                  label={t('settings.sshPassphrase')}
                  value={form.sshPassphrase}
                  onChange={e => handleChange('sshPassphrase', e.target.value)}
                  type="password"
                  helperText={t('settings.sshPassphraseHint')}
                  sx={{ mt: 2 }}
                />
              </Box>
            </Collapse>

            {/* SSH Password field */}
            <Collapse in={form.sshAuthMethod === 'password'}>
              <Box sx={{ mt: 2 }}>
                <Alert severity="warning" sx={{ mb: 2 }}>
                  {t('settings.sshPasswordWarning')}
                </Alert>
                
                <TextField
                  fullWidth
                  label={t('settings.sshPassword')}
                  value={form.sshPassword}
                  onChange={e => handleChange('sshPassword', e.target.value)}
                  type={showPassword ? 'text' : 'password'}
                  helperText={
                    initialData?.sshPassConfigured 
                      ? t('settings.sshPasswordConfiguredHint')
                      : undefined
                  }
                  slotProps={{ input: {
                    endAdornment: (
                      <InputAdornment position="end">
                        <IconButton onClick={() => setShowPassword(!showPassword)} size="small">
                          <i className={showPassword ? "ri-eye-off-line" : "ri-eye-line"} />
                        </IconButton>
                      </InputAdornment>
                    )
                  } }}
                />
              </Box>
            </Collapse>

            {/* Use sudo for privileged commands */}
            <FormControlLabel
              control={
                <Switch
                  checked={form.sshUseSudo}
                  onChange={e => setForm({ ...form, sshUseSudo: e.target.checked })}
                />
              }
              label={
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                  <Typography variant="body2">{t('settings.sshUseSudo')}</Typography>
                  <InfoTooltip text={t('settings.sshUseSudoHelper')} />
                </Box>
              }
              sx={{ mt: 1, ml: 0 }}
            />
            {form.sshUseSudo && (form.sshUser || 'root').trim() === 'root' && (
              <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', ml: 1 }}>
                {t('settings.sshSudoCheck.rootNoEffect')}
              </Typography>
            )}

            {/* Per-node SSH address and port (PVE): needs the saved connection's nodes */}
            {type === 'pve' && form.sshEnabled && (
              <Box sx={{ mt: 2 }}>
                <Typography variant='body2' sx={{ fontWeight: 600 }}>{t('settings.sshNodeEndpoints.title')}</Typography>
                <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block', mb: 1.5 }}>
                  {t('settings.sshNodeEndpoints.description')}
                </Typography>
                {isEdit && initialData?.id ? (
                  <NodeSshEndpointsEditor connectionId={initialData.id} defaultPort={form.sshPort} />
                ) : (
                  <Typography variant='caption' sx={{ color: 'text.secondary', display: 'block' }}>
                    {t('settings.sshNodeEndpoints.newConnectionHint')}
                  </Typography>
                )}
              </Box>
            )}

            {/* Test SSH Button (only in edit mode with existing connection) */}
            {isEdit && initialData?.id && form.sshEnabled && (
              <Box sx={{ mt: 2 }}>
                <Button
                  variant="outlined"
                  onClick={handleTestSSH}
                  disabled={testingSSH}
                  startIcon={testingSSH ? <CircularProgress size={16} /> : <i className="ri-plug-line" />}
                >
                  {t('settings.testSshConnection')}
                </Button>

                {sshTestResult && (
                  <Box sx={{ mt: 2 }}>
                    <Alert severity={sshTestResult.success ? 'success' : 'error'}>
                      <Typography variant="body2" sx={{ fontWeight: 600, mb: sshTestResult.nodes?.length ? 1 : 0 }}>
                        {sshTestResult.success
                          ? t('settings.sshTestSuccess')
                          : (sshTestResult.error || t('settings.sshTestFailed'))}
                      </Typography>
                      {sshTestResult.sudoSkipped === 'root' && (
                        <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', mb: 0.5 }}>
                          {t('settings.sshSudoCheck.rootSkipped')}
                        </Typography>
                      )}
                      {sudoUniform ? (
                        <SudoCheckLines check={sudoUniform} user={form.sshUser || 'root'} absentEverywhere={sudoAbsentEverywhere} scope={sudoScope} summaryCount={sshTestResult.nodes?.filter(n => n.status === 'ok').length} />
                      ) : (
                        <NotDeployedLine profiles={sudoAbsentEverywhere} />
                      )}
                      {/* Always render the per-node breakdown when present, even when the
                          overall test failed. In a cluster a single unreachable or
                          misconfigured node fails the whole test; the user needs to see
                          WHICH node failed and why instead of a bare "SSH test failed"
                          (issue #492). */}
                      {sshTestResult.nodes?.map(node => {
                        // Only a refused host key is curable from here: the row
                        // carries the key the node presented, to trust by its
                        // fingerprint. Auth, timeout and network failures are not.
                        const hostKey = node.status !== 'ok' ? node.host_key : undefined
                        const host = node.host || node.ip
                        const trustError = hostKey ? trustErrors[hostKey.endpoint] : undefined
                        const busy = !!hostKey && trustingEndpoint === hostKey.endpoint
                        const target = node.port ? formatSshEndpoint({ host, port: node.port }) : host
                        const sourceKey = node.address_source && SSH_ADDRESS_SOURCE_KEYS[node.address_source]
                        const source = sourceKey ? t(sourceKey) : null

                        return (
                          <Box key={node.node} sx={{ ml: 1 }}>
                            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
                              <i className={node.status === 'ok' ? "ri-check-line" : "ri-close-line"}
                                 style={{ color: node.status === 'ok' ? '#22c55e' : '#ef4444' }} />
                              <Typography variant="body2">
                                {node.node} ({source ? `${target}, ${source}` : target})
                              </Typography>
                              {node.error && !hostKey && (
                                <Typography variant="caption" color="error">
                                  - {node.error}
                                </Typography>
                              )}
                              {hostKey && (
                                <Typography variant="caption" sx={{ color: hostKey.state === 'mismatch' ? 'error.main' : 'warning.main' }}>
                                  - {t(hostKey.state === 'mismatch' ? 'settings.sshHostKeyChanged' : 'settings.sshHostKeyUnconfirmed')}
                                </Typography>
                              )}
                              {hostKey && (
                                <Tooltip title={t('settings.sshTrustHostKeyHelper')}>
                                  <span>
                                    <Button
                                      size="small"
                                      variant="outlined"
                                      color="warning"
                                      onClick={() => handleTrustHostKey(hostKey)}
                                      disabled={trustingEndpoint !== null || testingSSH}
                                      startIcon={busy
                                        ? <CircularProgress size={14} />
                                        : <i className="ri-shield-keyhole-line" />}
                                      sx={{ py: 0, minHeight: 26 }}
                                    >
                                      {t(hostKey.state === 'mismatch' ? 'settings.sshTrustNewHostKey' : 'settings.sshTrustHostKey')}
                                    </Button>
                                  </span>
                                </Tooltip>
                              )}
                            </Box>
                            {node.sudoCheck && !sudoUniform && <SudoCheckLines check={node.sudoCheck} user={form.sshUser || 'root'} absentEverywhere={sudoAbsentEverywhere} scope={sudoScope} showNotDeployed={false} />}
                            {hostKey && (
                              <Typography variant="caption" sx={{ display: 'block', ml: 3 }}>
                                {t('settings.sshHostKeyFingerprint', { keyType: hostKey.key_type, fingerprint: hostKey.fingerprint })}
                              </Typography>
                            )}
                            {/* Two stacked MUI captions sit side by side unless
                                each one is told to be a block. */}
                            {trustError && (
                              <Typography variant="caption" color="error" sx={{ display: 'block', ml: 3 }}>
                                {t('settings.sshTrustFailed', { error: trustError })}
                              </Typography>
                            )}
                          </Box>
                        )
                      })}
                      {sshTestResult.sudoRulesPartial && (
                        <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', mt: 1 }}>
                          {t('settings.sshSudoCheck.rulesPartial')}
                        </Typography>
                      )}
                    </Alert>
                  </Box>
                )}
              </Box>
            )}
          </Box>
        </Collapse>
          </>
        )}

        </Box>

        <Box role="tabpanel" hidden={currentTab !== 'siteRecovery'} sx={{ pt: 1 }}>
        {type === 'pve' && (
          <>
            {/* Section: Site Recovery (PVE only). Its own section rather than a
                field lost among the SSH credentials: the replication stream rides
                on the SSH trust above, so the field waits for SSH to be enabled,
                but what it configures is the replication traffic, not SSH. */}
            <SectionTitle icon="ri-refresh-line" title={t('settings.siteRecovery')} optional={t('common.optional')} info={t('settings.siteRecoveryInfo')} />

            <TextField
              fullWidth
              label={t('settings.replicationNetwork')}
              value={form.replicationNetwork}
              // Input mask: a keystroke that could no longer lead to an IPv4
              // CIDR is dropped. IPv4 is the overwhelmingly common case here.
              onChange={e => {
                if (isPartialIPv4Cidr(e.target.value)) handleChange('replicationNetwork', e.target.value)
              }}
              placeholder="10.10.50.0/24"
              disabled={!form.sshEnabled}
              error={form.sshEnabled && form.replicationNetwork !== '' && !isValidCidr(form.replicationNetwork)}
              helperText={
                !form.sshEnabled
                  ? t('settings.replicationNetworkNeedsSsh')
                  : (form.replicationNetwork !== '' && !isValidCidr(form.replicationNetwork) ? t('settings.errorReplicationNetworkInvalid') : undefined)
              }
              slotProps={{
                htmlInput: { inputMode: 'decimal' },
                input: {
                  endAdornment: (
                    <InputAdornment position="end">
                      <InfoTooltip text={t('settings.replicationNetworkHelper')} size={16} />
                    </InputAdornment>
                  )
                }
              }}
              sx={{ mt: 1 }}
            />
          </>
        )}

        </Box>

        <Box role="tabpanel" hidden={currentTab !== 'migrations'} sx={{ pt: 1 }}>
        {showMigrationsTab && !isXcpng && (
          <>
            {/* Bulk migration limits (ui#1332): how many migrations run at once
                into this cluster and into one of its nodes, or out of one ESXi
                host of this source. */}
            <SectionTitle icon="ri-stack-line" title={t('settings.migrationLimits')} optional={t('common.optional')} info={t(isVmware ? 'settings.migrationLimitsSourceInfo' : 'settings.migrationLimitsTargetInfo')} />
            <Box sx={{ mt: 1, mb: 1 }}>
              {(isVmware
                ? [['migrationMaxPerSourceHost', t('settings.migrationMaxPerSourceHost')]] as const
                : [['migrationMaxParallel', t('settings.migrationMaxParallel')], ['migrationMaxPerNode', t('settings.migrationMaxPerNode')]] as const
              ).map(([field, label]) => (
                <Box key={field} sx={{ mb: 1 }}>
                  <Typography variant="body2">
                    {label} <Box component="span" sx={{ fontWeight: 600 }} data-testid={`connection-${field}-value`}>{form[field]}</Box>
                  </Typography>
                  <Slider
                    sx={{ mx: 4, width: 'calc(100% - 64px)' }}
                    value={form[field]}
                    min={1}
                    max={MIGRATION_LIMIT_MAX}
                    step={1}
                    marks={[1, 5, 10, 15, 20].map(v => ({ value: v, label: `${v}` }))}
                    onChange={(_e, v) => handleChange(field, v as number)}
                    slotProps={{ input: { 'aria-label': label, 'data-testid': `connection-${field}` } as any }}
                  />
                </Box>
              ))}
              <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block' }}>
                {t(isVmware ? 'settings.migrationLimitsSourceCaption' : 'settings.migrationLimitsTargetCaption')}
              </Typography>
            </Box>
          </>
        )}
        {showMigrationsTab && (isVmware || isXcpng) && (
          <>
            {isVmware && <Divider sx={{ my: 2.5 }} />}
            {/* Warm migrations OUT of this source: how often a migration that
                waits for a manual cutover syncs again. Each sync snapshots the
                source VM, so this is what a waiting wave costs the platform. */}
            <SectionTitle icon="ri-time-line" title={t('settings.migrationSyncIntervalTitle')} optional={t('common.optional')} info={t('settings.migrationSyncIntervalInfo')} />
            <Box sx={{ mt: 1, mb: 1 }}>
              <Typography variant="body2">
                {t('settings.migrationSyncInterval')} <Box component="span" sx={{ fontWeight: 600 }} data-testid="connection-migrationSyncIntervalSec-value">{formatSyncInterval(SYNC_INTERVAL_STEPS_SEC[syncIntervalStepIndex(form.migrationSyncIntervalSec)])}</Box>
              </Typography>
              <Slider
                sx={{ mx: 4, width: 'calc(100% - 64px)' }}
                value={syncIntervalStepIndex(form.migrationSyncIntervalSec)}
                min={0}
                max={SYNC_INTERVAL_STEPS_SEC.length - 1}
                step={1}
                marks={[0, 4, 6, 8, 11].map(i => ({ value: i, label: formatSyncInterval(SYNC_INTERVAL_STEPS_SEC[i]) }))}
                onChange={(_e, v) => handleChange('migrationSyncIntervalSec', SYNC_INTERVAL_STEPS_SEC[v as number])}
                slotProps={{ input: { 'aria-label': t('settings.migrationSyncInterval'), 'data-testid': 'connection-migrationSyncIntervalSec' } as any }}
              />
              <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block' }}>
                {t('settings.migrationSyncIntervalCaption')}
              </Typography>
            </Box>
            {/* Warm copies OUT of this source: cap on what the copies reading
                from one of its hosts take together, whatever their batch. */}
            <Divider sx={{ my: 2.5 }} />
            <SectionTitle icon="ri-speed-line" title={t('copyRate.perHostTitle')} optional={t('common.optional')} info={t('copyRate.perHostInfo')} />
            <Box sx={{ mt: 1, mb: 1 }}>
              <CopyRateLimitField
                label={t('copyRate.perHost')}
                value={form.migrationCopyRateLimitPerHostMBps}
                onChange={v => handleChange('migrationCopyRateLimitPerHostMBps', v)}
                testId="connection-copy-rate-per-host"
              />
              <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', mt: 0.5 }}>
                {t('copyRate.perHostCaption')}
              </Typography>
            </Box>
          </>
        )}
        {showMigrationsTab && type === 'pve' && (
          <>
            <Divider sx={{ my: 2.5 }} />
            {/* Section: warm migrations INTO this cluster (roadmap#45, Enterprise).
                The zeroing cap protects the array behind this cluster's thick
                storage, whatever the source hypervisor: it belongs to the target. */}
            <SectionTitle icon="ri-exchange-line" title={t('settings.warmMigrationTarget')} optional={t('common.optional')} info={t('settings.warmMigrationTargetInfo')} />

            <Box sx={{ mt: 2 }}>
              <ZeroRateSlider
                value={zeroRateValue}
                onChange={v => handleChange('warmZeroRateLimitMBps', v > 0 ? String(v) : '')}
                label={t('settings.warmZeroRateLimitLabel')}
                help={t('settings.warmZeroRateLimitHelper')}
                ariaLabel={t('settings.warmZeroRateLimit')}
                testId="connection-warm-zero-rate-limit"
                valueTestId="connection-warm-zero-rate-value"
              />
              <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block' }}>
                {t('settings.warmZeroRateLimitCaption')}
              </Typography>
            </Box>

            {/* Post-copy integrity check (roadmap#1): every copied disk is
                sampled on both sides before the VM is handed over. */}
            <Divider sx={{ my: 2.5 }} />
            <FormControlLabel
              control={<Switch checked={form.integrityCheckEnabled} onChange={e => handleChange('integrityCheckEnabled', e.target.checked)} data-testid="connection-integrity-enabled" />}
              label={
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                  <Typography variant="body2">{t('settings.integrityCheck')}</Typography>
                  <InfoTooltip text={t('settings.integrityCheckHelper')} size={16} />
                </Box>
              }
            />
            {form.integrityCheckEnabled && (
              <Box sx={{ mt: 1 }}>
                {([
                  ['integrityRegionCount', t('settings.integrityRegionCount'), 0, INTEGRITY_REGION_COUNT_MAX, [0, 8, 16, 32, 64], (v: number) => `${v}`],
                  ['integrityRegionSizeMiB', t('settings.integrityRegionSize'), 1, INTEGRITY_REGION_SIZE_MIB_MAX, [1, 16, 32, 64], (v: number) => `${v} MiB`],
                ] as const).map(([field, label, min, max, marks, fmt]) => (
                  <Box key={field} sx={{ mb: 1 }}>
                    <Typography variant="body2">
                      {label} <Box component="span" sx={{ fontWeight: 600 }} data-testid={`connection-${field}-value`}>{fmt(form[field])}</Box>
                    </Typography>
                    <Slider
                      sx={{ mx: 4, width: 'calc(100% - 64px)' }}
                      value={form[field]}
                      min={min}
                      max={max}
                      step={1}
                      marks={marks.map(v => ({ value: v, label: fmt(v) }))}
                      onChange={(_e, v) => handleChange(field, v as number)}
                      slotProps={{ input: { 'aria-label': label, 'data-testid': `connection-${field}` } as any }}
                    />
                  </Box>
                ))}
              </Box>
            )}
            <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block' }} data-testid="connection-integrity-cost">
              {form.integrityCheckEnabled
                ? t('settings.integrityCost', { seconds: estimateIntegritySecondsPerDisk({ enabled: true, regionCount: form.integrityRegionCount, regionSizeMiB: form.integrityRegionSizeMiB }) })
                : t('settings.integrityOff')}
            </Typography>
          </>
        )}

        </Box>

        <Box role="tabpanel" hidden={currentTab !== 'location'} sx={{ pt: 1 }}>
        {!isExternalHypervisor && (
          <>
            {/* Section: Location (optionnelle) — PVE/PBS only */}
            <SectionTitle icon="ri-map-pin-line" title={t('settings.location')} optional={t('common.optional')} info={t('settings.locationInfo')} />

            <Box sx={{ display: 'flex', gap: 2, mt: 1 }}>
              <TextField
                label={t('settings.locationLabel')}
                value={form.locationLabel}
                onChange={e => handleChange('locationLabel', e.target.value)}
                placeholder="Paris DC1, Frankfurt, ..."
                sx={{ flex: 2 }}
              />
              <TextField
                label={t('settings.latitude')}
                value={form.latitude}
                onChange={e => handleChange('latitude', e.target.value.replaceAll(',', '.'))}
                placeholder="48.8566"
                sx={{ flex: 1 }}
                slotProps={{ input: { inputProps: { min: -90, max: 90, step: 'any' } } }}
              />
              <TextField
                label={t('settings.longitude')}
                value={form.longitude}
                onChange={e => handleChange('longitude', e.target.value.replaceAll(',', '.'))}
                placeholder="2.3522"
                sx={{ flex: 1 }}
                slotProps={{ input: { inputProps: { min: -180, max: 180, step: 'any' } } }}
              />
            </Box>
            <Autocomplete
              sx={{ mt: 2 }}
              options={COUNTRIES}
              getOptionLabel={c => c.name}
              isOptionEqualToValue={(a, b) => a.code === b.code}
              value={findCountry(form.country) ?? null}
              onChange={(_e, v) => handleChange('country', v?.code ?? '')}
              renderOption={(props, option) => {
                const { key, ...rest } = props as any
                return (
                  <Box component="li" key={option.code} {...rest} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                    <CountryFlag code={option.code} size={20} />
                    <span>{option.name}</span>
                    <Typography component="span" variant="caption" sx={{ ml: 'auto', opacity: 0.5 }}>
                      {option.code}
                    </Typography>
                  </Box>
                )
              }}
              renderInput={params => (
                <TextField
                  {...params}
                  label={t('settings.country')}
                  placeholder={t('settings.countryPlaceholder')}
                  slotProps={{ ...params.slotProps, input: {
                    ...params.slotProps.input,
                    startAdornment: form.country ? (
                      <InputAdornment position="start">
                        <CountryFlag code={form.country} size={20} />
                      </InputAdornment>
                    ) : undefined,
                  } }}
                />
              )}
            />
          </>
        )}
        </Box>

        {/* The log collection has its own Apply: it installs or removes a
            forwarder on the nodes, which saving the connection must not do. */}
        {logsConnectionId && (
          <Box role="tabpanel" hidden={currentTab !== 'logs'} sx={{ pt: 1 }}>
            <LogCollectionTab connectionId={logsConnectionId} active={open && currentTab === 'logs'} />
          </Box>
        )}
      </DialogContent>

      <DialogActions>
        <Button onClick={onClose} disabled={saving}>
          {t('common.cancel')}
        </Button>
        <Button
          variant="contained"
          color={isPbs ? 'secondary' : 'primary'}
          onClick={handleSave}
          disabled={saving || !form.name.trim() || !form.baseUrl.trim() || (!isExternalHypervisor && !isEdit && !tokenId.trim() && !tokenSecret.trim() && !form.apiToken.trim()) || (isExternalHypervisor && !isEdit && !form.vmwarePassword)}
          startIcon={saving ? <CircularProgress size={16} /> : <i className="ri-save-line" />}
        >
          {t('common.save')}
        </Button>
      </DialogActions>
      {tlsPrompt && (
        <TlsTrustDialog
          open
          subject={tlsPrompt.form.baseUrl}
          kind={isPbs ? 'pbs' : 'pve'}
          isNew={!tlsPrompt.view.authority}
          state={{ status: 'confirm', view: tlsPrompt.view }}
          busy={saving}
          error={tlsPrompt.error}
          onConfirm={confirmTls}
          onClose={() => setTlsPrompt(null)}
        />
      )}
    </Dialog>
  )
}
