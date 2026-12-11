'use client'

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { useTranslations } from 'next-intl'
import type { CcmPrereqCapture, CcmRestorePlan, HaResourceCapture, ReplicationJobCapture, SiteRecoveryJobRef } from '@/lib/migration/ccm-prereqs.types'
import { storageSupportsReplication } from '@/lib/migration/ccm-prereqs.types'
import { isSharedStorage } from '@/lib/proxmox/storage'
import { snapshotsToClear, type SnapshotMigrationBlocker } from '@/lib/migration/snapshotMigrationBlockers'
import type { TargetStoragePlan } from '@/lib/migration/targetStoragePlan'
import { DiskSnapshotRefsAlert } from '@/components/hardware/DiskSnapshotRefsAlert'
import PendingChangesWarning from '@/components/migration/PendingChangesWarning'
import { computeNegativeAffinityConflicts, getAffinityPeers, type AffinityPeer, type HaRule, type HaStatusEntry } from '@/lib/proxmox/haAffinity'
import { GIB, pveDriveSize } from '@/lib/proxmox/diskSize'

import {
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  Button,
  TextField,
  FormControl,
  InputLabel,
  Select,
  MenuItem,
  FormControlLabel,
  Checkbox,
  Switch,
  List,
  ListItem,
  ListItemText,
  Box,
  Typography,
  Stack,
  Alert,
  CircularProgress,
  Tabs,
  Tab,
  Tooltip,
  Divider,
  Chip,
  InputAdornment,
  Collapse,
  useTheme,
} from '@mui/material'

import { useLicense, Features } from '@/contexts/LicenseContext'

import { formatBytes } from '@/utils/format'
import AppDialogTitle from '@/components/ui/AppDialogTitle'

// Types
type NodeInfo = {
  node: string
  status: string
  cpu?: number
  maxcpu?: number
  mem?: number
  maxmem?: number
}

type StorageInfo = {
  storage: string
  type: string
  avail?: number
  total?: number
  shared?: number
  content?: string
}

type LocalDiskInfo = {
  id: string
  storage: string
  size: number
  format?: string
  isLocal: boolean
}

// Types CPU connus avec leur niveau de compatibilité
const CPU_COMPATIBILITY_LEVELS: Record<string, { level: number; label: string; description: string; color: string }> = {
  'qemu64': { level: 1, label: 'qemu64', description: 'Basic QEMU CPU - Maximum compatibility', color: '#9e9e9e' },
  'kvm64': { level: 2, label: 'kvm64', description: 'Basic KVM CPU', color: '#9e9e9e' },
  'x86-64-v2': { level: 3, label: 'x86-64-v2', description: 'Nehalem+ (2008+)', color: '#4caf50' },
  'x86-64-v2-AES': { level: 4, label: 'x86-64-v2-AES', description: 'Westmere+ with AES (2010+) - Recommended', color: '#4caf50' },
  'x86-64-v3': { level: 5, label: 'x86-64-v3', description: 'Haswell+ (2013+)', color: '#2196f3' },
  'x86-64-v4': { level: 6, label: 'x86-64-v4', description: 'Skylake-X+ with AVX-512 (2017+)', color: '#9c27b0' },
  'host': { level: 99, label: 'host', description: 'Pass-through host CPU - No live migration', color: '#f44336' },
}

// Mapping des modèles CPU physiques vers leur génération approximative
const CPU_MODEL_GENERATIONS: Record<string, string> = {
  'Nehalem': 'x86-64-v2',
  'Westmere': 'x86-64-v2-AES',
  'SandyBridge': 'x86-64-v2-AES',
  'IvyBridge': 'x86-64-v2-AES',
  'Haswell': 'x86-64-v3',
  'Broadwell': 'x86-64-v3',
  'Skylake': 'x86-64-v3',
  'Cascadelake': 'x86-64-v3',
  'Icelake': 'x86-64-v4',
  'Sapphirerapids': 'x86-64-v4',
  'Opteron': 'x86-64-v2',
  'EPYC': 'x86-64-v3',
  'EPYC-Rome': 'x86-64-v3',
  'EPYC-Milan': 'x86-64-v3',
  'EPYC-Genoa': 'x86-64-v4',
}


// Type pour les connexions distantes (autres clusters)
type RemoteConnection = {
  id: string
  name: string
  host: string
  status?: 'online' | 'offline' | 'unknown'
  isCluster?: boolean
  nodes?: NodeInfo[]
}

type MigrateVmDialogProps = {
  open: boolean
  onClose: () => void
  /** `moveFirst`: disks to move to `targetStorage` before migrating (#1402), HA-managed guests. */
  onMigrate: (targetNode: string, online: boolean, targetStorage?: string, withLocalDisks?: boolean, moveFirst?: ReadonlyArray<string>) => Promise<void>
  onCrossClusterMigrate?: (params: CrossClusterMigrateParams) => Promise<void>
  connId: string
  currentNode: string
  vmName: string
  vmid: string
  vmStatus: string
  vmType?: 'qemu' | 'lxc'
  isCluster?: boolean // false = standalone node, only show cross-cluster migration
}

export type CrossClusterMigrateParams = {
  targetConnectionId: string
  targetNode: string
  targetVmid?: number
  targetStorage: string
  targetBridge: string
  online: boolean
  deleteSource: boolean
  bwlimit?: number
  restore?: (CcmRestorePlan & { rollbackOnFailure?: boolean })
  /**
   * Move without copy (ui#1460): the stopped guest keeps its disks on a
   * storage both clusters reach and its VMID; only `targetConnectionId`,
   * `targetNode`, `targetBridge` and `start` apply.
   */
  handover?: boolean
  /** With `handover`: start the guest on the target once it is there. */
  start?: boolean
}

export function mergeCapture(prev: CcmPrereqCapture | null, next: CcmPrereqCapture): CcmPrereqCapture {
  const replication = new Map((prev?.replication || []).map(job => [job.id, job]))
  for (const job of next.replication) {
    if (!replication.has(job.id)) replication.set(job.id, job)
  }

  return {
    ha: prev?.ha ?? next.ha,
    replication: [...replication.values()],
    snapshotsDeleted: [...new Set([...(prev?.snapshotsDeleted || []), ...next.snapshotsDeleted])],
  }
}

/**
 * Short domain name per check code, so a check reads as one line instead of a
 * banner. The issue's own `message` becomes the line's detail and `details` its
 * tooltip, so the wording still comes from the route.
 */
type SourcePrereqs = {
  ha: HaResourceCapture | null
  replication: ReplicationJobCapture[]
  snapshots: string[]
  siteRecoveryJobs: SiteRecoveryJobRef[]
}

/**
 * Detail wording per check code, rendered from the issue's `context` so a row
 * shows the values in the reader's language instead of repeating its own label
 * with the route's English sentence. Codes absent here fall back to `message`.
 */
const CHECK_DETAIL_KEY: Record<string, string> = {
  SOURCE_VM_NOT_FOUND: 'sourceVm',
  HA_RULES_NOT_PORTABLE: 'haRules',
  REPLICATION_CHECK_FAILED: 'checkFailed',
  SNAPSHOTS_CHECK_FAILED: 'checkFailed',
  CLOUD_INIT_DRIVE: 'cloudInit',
  CPU_HOST: 'cpuType',
  CPU_HOST_MISMATCH: 'cpuMismatch',
  CPU_TYPE_NOT_ON_TARGET: 'cpuNotOnTarget',
  CPU_TYPE_CHECK_FAILED: 'cpuCheckFailed',
  TARGET_NODE_NOT_FOUND: 'targetNodeNotFound',
  TARGET_NODE_OFFLINE: 'targetNodeOffline',
  TARGET_CLUSTER_UNREACHABLE: 'targetClusterUnreachable',
  TARGET_STORAGE_NOT_FOUND: 'storageNotFound',
  TARGET_STORAGE_NO_IMAGES: 'storageNoImages',
  TARGET_STORAGE_NO_ROOTDIR: 'storageNoRootdir',
  TARGET_STORAGE_LOW_SPACE: 'storageLowSpace',
  STORAGE_FORMAT_MISMATCH: 'storageFormat',
  TARGET_STORAGE_CHECK_FAILED: 'checkFailed',
  TARGET_BRIDGE_NOT_FOUND: 'bridgeNotFound',
  TARGET_NOT_A_BRIDGE: 'notABridge',
  TARGET_NETWORK_CHECK_FAILED: 'checkFailed',
  MTU_MISMATCH: 'mtuMismatch',
  VMID_EXISTS_ON_TARGET: 'vmidExists',
  INSUFFICIENT_CPU: 'insufficientCpu',
  INSUFFICIENT_MEMORY: 'insufficientMemory',
  TARGET_TUNNEL_TOO_OLD: 'tunnelTooOld',
  GUEST_RUNNING: 'guestRunning',
  NOT_PORTABLE: 'notPortable',
  ISO_DETACHED: 'isoDetached',
  POOL_NOT_CARRIED: 'poolNotCarried',
  VMID_REUSABLE_ON_SOURCE: 'vmidReusable',
  CONTAINER_IN_VDC: 'containerInVdc',
  CONTAINER_RESTART: 'containerRestart',
  BACKUP_JOBS_NOT_CLEANED: 'backupJobsKept',
  DELETE_NOT_ALLOWED: 'deleteNotAllowed',
}

const CHECK_LABEL_SLUG: Record<string, string> = {
  HA_ENABLED: 'ha',
  HA_RULES_NOT_PORTABLE: 'haRules',
  SITE_RECOVERY_JOB: 'siteRecovery',
  REPLICATION_CONFIGURED: 'replication',
  REPLICATION_CHECK_FAILED: 'replication',
  SNAPSHOTS_PRESENT: 'snapshots',
  SNAPSHOTS_CHECK_FAILED: 'snapshots',
  CPU_HOST: 'cpu',
  CPU_HOST_MISMATCH: 'cpu',
  CPU_TYPE_NOT_ON_TARGET: 'cpu',
  CPU_TYPE_CHECK_FAILED: 'cpu',
  CLOUD_INIT_DRIVE: 'cloudInit',
  MTU_MISMATCH: 'network',
  TARGET_BRIDGE_NOT_FOUND: 'network',
  TARGET_NOT_A_BRIDGE: 'network',
  TARGET_NETWORK_CHECK_FAILED: 'network',
  TARGET_NODE_NOT_FOUND: 'targetNode',
  TARGET_NODE_OFFLINE: 'targetNode',
  TARGET_CLUSTER_UNREACHABLE: 'targetNode',
  TARGET_STORAGE_NOT_FOUND: 'storage',
  TARGET_STORAGE_NO_IMAGES: 'storage',
  TARGET_STORAGE_NO_ROOTDIR: 'storage',
  TARGET_STORAGE_LOW_SPACE: 'storage',
  STORAGE_FORMAT_MISMATCH: 'storage',
  TARGET_STORAGE_CHECK_FAILED: 'storage',
  VMID_EXISTS_ON_TARGET: 'vmid',
  INSUFFICIENT_CPU: 'targetResources',
  INSUFFICIENT_MEMORY: 'targetResources',
  TARGET_TUNNEL_TOO_OLD: 'pveVersion',
  SOURCE_VM_NOT_FOUND: 'sourceVm',
  GUEST_RUNNING: 'guestState',
  SSH_REQUIRED: 'ssh',
  NOT_PORTABLE: 'portability',
  ISO_DETACHED: 'cdrom',
  POOL_NOT_CARRIED: 'pool',
  VMID_REUSABLE_ON_SOURCE: 'vmid',
  CONTAINER_IN_VDC: 'vdc',
  CONTAINER_RESTART: 'guestState',
  BACKUP_JOBS_NOT_CLEANED: 'backupJobs',
  DELETE_NOT_ALLOWED: 'deleteSource',
}

const CHECK_ROW_GLYPH: Record<string, { icon: string; color: string }> = {
  error: { icon: 'ri-close-circle-fill', color: 'error.main' },
  warning: { icon: 'ri-alert-fill', color: 'warning.main' },
  success: { icon: 'ri-checkbox-circle-fill', color: 'success.main' },
}

export type CheckRowSeverity = 'error' | 'warning' | 'success' | 'busy'

/**
 * One check on a single line: glyph, domain, detail, and its remediation button.
 *
 * Replaces the stack of MUI Alerts this tab used to render. Six banners for
 * five facts pushed the modal past the viewport, so the detail is ellipsized
 * with the full text in a tooltip rather than wrapped over three lines.
 */
function CheckRow({
  severity,
  label,
  detail,
  tooltip,
  action,
}: {
  severity: CheckRowSeverity
  label?: string
  detail?: string
  tooltip?: string
  action?: React.ReactNode
}) {
  const glyph = CHECK_ROW_GLYPH[severity]

  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 1.25, py: 0.75, minHeight: 34 }}>
      {glyph ? (
        // Box, never a raw <i>: a theme colour token in a plain style attribute
        // is dropped without a word.
        <Box component="i" className={glyph.icon} sx={{ fontSize: 16, color: glyph.color, flexShrink: 0 }} />
      ) : (
        <CircularProgress size={14} sx={{ flexShrink: 0 }} />
      )}
      {label && (
        <Typography variant="body2" fontWeight={600} sx={{ flexShrink: 0 }}>
          {label}
        </Typography>
      )}
      <Tooltip title={tooltip && tooltip !== detail ? tooltip : ''} placement="top">
        <Typography variant="caption" color="text.secondary" noWrap sx={{ flex: 1, minWidth: 0 }}>
          {detail}
        </Typography>
      </Tooltip>
      {action}
    </Box>
  )
}

/**
 * One choice on one framed line: glyph, label, caption and its switch. The
 * frame and the glyph take `tone` while the choice is on.
 */
function SwitchRow({
  checked,
  onChange,
  disabled,
  label,
  caption,
  testId,
  icon,
  tone,
}: {
  checked: boolean
  onChange: (checked: boolean) => void
  disabled: boolean
  label: string
  caption: string
  testId: string
  icon: string
  tone: string
}) {
  const on = checked && !disabled

  return (
    <Box
      data-testid={testId}
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 1,
        pl: 1.25,
        pr: 0.5,
        py: 0.75,
        minHeight: 40,
        border: 1,
        borderColor: on ? tone : 'divider',
        borderRadius: 1.5,
      }}
    >
      <Box component="i" className={icon} sx={{ fontSize: 16, flexShrink: 0, color: on ? tone : 'text.disabled' }} />
      {/* Label above its caption, both free to wrap: a long caption (German,
          a container restart) must never be cut off. */}
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography variant="body2" fontWeight={600} sx={{ lineHeight: 1.4 }}>
          {label}
        </Typography>
        <Typography variant="caption" color="text.secondary" component="div" sx={{ lineHeight: 1.4 }}>
          {caption}
        </Typography>
      </Box>
      <Switch
        size="small"
        checked={on}
        onChange={e => onChange(e.target.checked)}
        disabled={disabled}
        slotProps={{ input: { 'aria-label': label } }}
      />
    </Box>
  )
}

/**
 * The live/offline choice on one line (#1392): it decides whether the service
 * goes down, so it gets a framed row and a switch instead of a small checkbox
 * at the bottom of the form.
 */
function OnlineMigrationRow({
  restart = false,
  ...row
}: {
  /** A running container cannot move live: PVE stops it, moves it and starts it again. */
  restart?: boolean
  checked: boolean
  onChange: (checked: boolean) => void
  disabled: boolean
  label: string
  caption: string
  testId: string
}) {
  // Green only when the service really stays up; amber for a restart
  // migration. A stopped guest migrates offline whatever was ticked: the row
  // never shows "on" then (SwitchRow turns a disabled choice off).
  return <SwitchRow {...row} icon={restart ? 'ri-restart-line' : 'ri-pulse-line'} tone={restart ? 'warning.main' : 'success.main'} />
}

/** The caption of a closed move without copy, per reason the route gives. */
const HANDOVER_REASON_KEY: Record<string, string> = {
  SSH_SOURCE: 'reasonSshSource',
  SSH_TARGET: 'reasonSshTarget',
  NOT_PORTABLE: 'reasonNotPortable',
  STORAGE_NOT_SHARED: 'reasonStorage',
}

/** What remote-migrate/shared-storage answers for one target node (ui#1460). */
type SharedStorageAnswer = {
  eligible: boolean
  relevant: boolean
  reasons: string[]
  storages: { storage: string; ok: boolean; target?: string }[]
  blockers: string[]
}

// Tab Panel component
function TabPanel({ children, value, index, ...other }: { children?: React.ReactNode; value: number; index: number; [key: string]: any }) {
  return (
    <div
      role="tabpanel"
      hidden={value !== index}
      id={`migrate-tabpanel-${index}`}
      aria-labelledby={`migrate-tab-${index}`}
      {...other}
    >
      {value === index && <Box sx={{ pt: 2 }}>{children}</Box>}
    </div>
  )
}

export function MigrateVmDialog({
  open,
  onClose,
  onMigrate,
  onCrossClusterMigrate,
  connId,
  currentNode,
  vmName,
  vmid,
  vmStatus,
  vmType = 'qemu',
  isCluster = true
}: MigrateVmDialogProps) {
  const t = useTranslations()
  const theme = useTheme()
  const isDark = theme.palette.mode === 'dark'
  const { hasFeature, loading: licenseLoading } = useLicense()

  // Check if cross-cluster migration feature is available
  const crossClusterAvailable = !licenseLoading && hasFeature(Features.CROSS_CLUSTER_MIGRATION)

  // Tab state: 0 = Local Migration, 1 = Cross-Cluster Migration
  const [activeTab, setActiveTab] = useState(0)
  
  // Common states
  const [migrating, setMigrating] = useState(false)
  const [error, setError] = useState<string | null>(null)
  
  // ========== LOCAL MIGRATION STATES ==========
  const [nodes, setNodes] = useState<NodeInfo[]>([])
  const [nodesLoading, setNodesLoading] = useState(false)
  const [selectedNode, setSelectedNode] = useState<string>('')
  const [onlineMigration, setOnlineMigration] = useState(true)
  const [vmDisks, setVmDisks] = useState<LocalDiskInfo[]>([])
  const [storages, setStorages] = useState<StorageInfo[]>([])
  const [storagesLoading, setStoragesLoading] = useState(false)
  const [selectedStorage, setSelectedStorage] = useState<string>('__current__')
  
  // CPU Compatibility states
  const [vmCpuType, setVmCpuType] = useState<string>('')
  
  // ========== CROSS-CLUSTER MIGRATION STATES ==========
  const [sourceSSHEnabled, setSourceSSHEnabled] = useState<boolean | null>(null)
  const [remoteConnections, setRemoteConnections] = useState<RemoteConnection[]>([])
  const [remoteConnectionsLoading, setRemoteConnectionsLoading] = useState(false)
  const [selectedRemoteConn, setSelectedRemoteConn] = useState<string>('')
  const [remoteNodes, setRemoteNodes] = useState<NodeInfo[]>([])
  const [remoteNodesLoading, setRemoteNodesLoading] = useState(false)
  const [selectedRemoteNode, setSelectedRemoteNode] = useState<string>('')
  const [remoteStorages, setRemoteStorages] = useState<StorageInfo[]>([])
  const [remoteStoragesLoading, setRemoteStoragesLoading] = useState(false)
  const [selectedRemoteStorage, setSelectedRemoteStorage] = useState<string>('')
  const [remoteBridges, setRemoteBridges] = useState<string[]>([])
  const [remoteBridgesLoading, setRemoteBridgesLoading] = useState(false)
  const [selectedRemoteBridge, setSelectedRemoteBridge] = useState<string>('')
  const [targetVmid, setTargetVmid] = useState<number | ''>('')
  const [deleteSourceAfter, setDeleteSourceAfter] = useState(false)
  const [bwLimit, setBwLimit] = useState<number | ''>('')
  const [showAdvanced, setShowAdvanced] = useState(false)

  // ========== MOVE WITHOUT COPY (ui#1460) ==========
  // The proof is stored with the target it was made for: a node switch reads
  // as unknown until its own answer lands.
  const [sharedStorage, setSharedStorage] = useState<{ key: string; answer: SharedStorageAnswer | null } | null>(null)
  const [handoverMode, setHandoverMode] = useState(false)
  // Frozen when the move without copy is chosen: a guest shut down from its
  // row turns "stopped" in the inventory a second later, and following the
  // live status then landed it stopped (lab 27/11).
  const [startChoice, setStartChoice] = useState<boolean | null>(null)
  const [shutdownBusy, setShutdownBusy] = useState(false)
  
  // ========== HA STATE ==========
  const [isHaManaged, setIsHaManaged] = useState(false)
  const [haState, setHaState] = useState<string>('')
  const [haGroup, setHaGroup] = useState<string>('')
  const [haLoading, setHaLoading] = useState(false)
  const [haRules, setHaRules] = useState<HaRule[]>([])
  const [haStatusEntries, setHaStatusEntries] = useState<HaStatusEntry[]>([])

  // ========== PRE-MIGRATION VALIDATION ==========
  type RemediationHint =
    | { kind: 'ha'; sid: string; state?: string; group?: string; reversible: true }
    | { kind: 'replication'; jobs: { id: string; target: string; schedule?: string }[]; reversible: true }
    | { kind: 'snapshots'; names: string[]; reversible: false }
    | { kind: 'shutdown'; reversible: true }

  type ValidationIssue = {
    type: 'error' | 'warning'
    code: string
    message: string
    details?: string
    /** Values behind the message, rendered under the row's own label. */
    context?: Record<string, string | number>
    remediation?: RemediationHint
    siteRecovery?: SiteRecoveryJobRef
  }
  const [validationIssues, setValidationIssues] = useState<ValidationIssue[]>([])
  const [validationLoading, setValidationLoading] = useState(false)
  const [validationDone, setValidationDone] = useState(false)
  const [prereqCapture, setPrereqCapture] = useState<CcmPrereqCapture | null>(null)
  const [prereqBusy, setPrereqBusy] = useState(false)
  const [prereqError, setPrereqError] = useState<string | null>(null)
  const [prereqPendingJobs, setPrereqPendingJobs] = useState<string[]>([])
  const [sourcePrereqs, setSourcePrereqs] = useState<SourcePrereqs | null>(null)
  const [snapshotConfirmOpen, setSnapshotConfirmOpen] = useState(false)
  const [restoreEnabled, setRestoreEnabled] = useState(true)
  const [restoreHaState, setRestoreHaState] = useState<string>('')
  const [restoreReplTarget, setRestoreReplTarget] = useState<string>('')
  const [restoreReplSchedule, setRestoreReplSchedule] = useState<string>('*/15')
  const [restoreReplRate, setRestoreReplRate] = useState<number | ''>('')
  
  // PVE applies a target storage to the local disks only (roadmap#193): a disk
  // on shared storage stays where it is, whatever storage is picked.
  const localDisks = useMemo(() => vmDisks.filter(d => d.isLocal), [vmDisks])
  const sharedDisks = useMemo(() => vmDisks.filter(d => !d.isLocal), [vmDisks])
  const hasLocalDisks = localDisks.length > 0

  // Storages the local disks sit on now, the "keep current" choice.
  const currentStorageNames = useMemo(() => {
    const names = [...new Set(localDisks.map(d => d.storage))]
    return names.sort((a, b) => a.localeCompare(b))
  }, [localDisks])

  // The storage sent to PVE: none unless a local disk is there to land on it.
  const effectiveTargetStorage = hasLocalDisks && selectedStorage !== '__current__' ? selectedStorage : undefined

  const vmSid = `${vmType === 'lxc' ? 'ct' : 'vm'}:${vmid}`

  // Nœuds hébergeant une ressource en affinité négative avec cette VM (règles HA PVE 9)
  const affinityConflictsByNode = useMemo(() => {
    if (!isHaManaged) return new Map<string, AffinityPeer[]>()

    return computeNegativeAffinityConflicts(vmSid, haRules, haStatusEntries)
  }, [isHaManaged, vmSid, haRules, haStatusEntries])

  // Ressources en affinité positive : le HA manager les co-migre avec la VM
  const positiveAffinityPeers = useMemo(() => {
    if (!isHaManaged) return [] as AffinityPeer[]

    return getAffinityPeers(vmSid, haRules, 'positive', haStatusEntries)
  }, [isHaManaged, vmSid, haRules, haStatusEntries])

  const selectedNodeConflicts = selectedNode ? (affinityConflictsByNode.get(selectedNode) || []) : []
  const selectedNodeBlocked = selectedNodeConflicts.some(p => p.running)

  // Reset states when dialog opens
  useEffect(() => {
    if (open) {
      // If standalone (not cluster), default to cross-cluster tab
      setActiveTab(isCluster ? 0 : 1)
      setError(null)
      setSelectedNode('')
      setSelectedRemoteConn('')
      setSelectedRemoteNode('')
      setSelectedRemoteStorage('')
      setSelectedRemoteBridge('')
      setTargetVmid('')
      setDeleteSourceAfter(false)
      setBwLimit('')
      setSharedStorage(null)
      setHandoverMode(false)
      setStartChoice(null)
      setShutdownBusy(false)
      setIsHaManaged(false)
      setHaState('')
      setHaGroup('')
      setHaRules([])
      setHaStatusEntries([])
      setValidationIssues([])
      setValidationDone(false)
      setPrereqCapture(null)
      setPrereqBusy(false)
      setPrereqError(null)
      setPrereqPendingJobs([])
      setSourcePrereqs(null)
      setSnapshotConfirmOpen(false)
      setRestoreEnabled(true)
      setRestoreHaState('')
      setRestoreReplTarget('')
      setRestoreReplSchedule('*/15')
      setRestoreReplRate('')
    }
  }, [open])

  // ========== LOCAL MIGRATION: Load nodes ==========
  useEffect(() => {
    if (!open || !connId || activeTab !== 0) return
    
    let cancelled = false
    const loadNodes = async () => {
      setNodesLoading(true)
      setError(null)
      
      try {
        const res = await fetch(`/api/v1/connections/${encodeURIComponent(connId)}/nodes`)
        const json = await res.json()
        if (cancelled) return
        
        if (json.data && Array.isArray(json.data)) {
          const availableNodes = json.data
            .filter((n: any) => n.node !== currentNode && n.status === 'online' && n.hastate !== 'maintenance')
            .map((n: NodeInfo) => ({
              node: n.node,
              status: n.status,
              cpu: n.cpu,
              maxcpu: n.maxcpu,
              mem: n.mem,
              maxmem: n.maxmem
            }))

          setNodes(availableNodes)

          if (availableNodes.length > 0) {
            const recommended = getRecommendedNode(availableNodes)
            setSelectedNode(recommended.node)
          }
        }
      } catch (e: any) {
        if (cancelled) return
        console.error('Error loading nodes:', e)
        setError('Failed to load nodes list')
      } finally {
        if (!cancelled) setNodesLoading(false)
      }
    }

    void loadNodes()
    return () => { cancelled = true }
  }, [open, connId, currentNode, activeTab])
  
  // ========== LOCAL MIGRATION: Load VM config to detect disks ==========
  useEffect(() => {
    if (!open || !connId || !vmid || !currentNode) return
    
    let cancelled = false
    const loadVmConfig = async () => {
      try {
        let configRes = await fetch(`/api/v1/connections/${encodeURIComponent(connId)}/guests/${vmType}/${encodeURIComponent(currentNode)}/${encodeURIComponent(vmid)}/config`)
        if (cancelled) return
        
        if (!configRes.ok) {
          setVmDisks([])
          return
        }
        
        const configJson = await configRes.json()
        if (cancelled) return
        const config = configJson.data || {}
        
        const foundDisks: LocalDiskInfo[] = []
        const diskPatterns = vmType === 'qemu' 
          ? /^(scsi|virtio|ide|sata|efidisk|tpmstate)\d+$/
          : /^(rootfs|mp\d+)$/
        
        // Load source node storages to determine which are shared
        const sharedStorages = new Set<string>()
        try {
          const storagesRes = await fetch(`/api/v1/connections/${encodeURIComponent(connId)}/nodes/${encodeURIComponent(currentNode)}/storages`)
          if (storagesRes.ok) {
            const storagesJson = await storagesRes.json()
            for (const s of (storagesJson.data || [])) {
              if (isSharedStorage(s)) sharedStorages.add(s.storage)
            }
          }
        } catch {}
        if (cancelled) return

        for (const [key, value] of Object.entries(config)) {
          // A CD-ROM drive (ISO or empty) holds no guest disk: never offer to move it.
          if (diskPatterns.test(key) && typeof value === 'string' && !/(^|,)media=cdrom(,|$)/.test(value)) {
            const diskStr = value as string
            const storageMatch = /^([^:]+):/.exec(diskStr)

            if (storageMatch) {
              const storageName = storageMatch[1]
              const sizeGB = pveDriveSize(diskStr) / GIB

              const formatMatch = /\.(qcow2|raw|vmdk)/.exec(diskStr)
              const isLocal = !sharedStorages.has(storageName)

              foundDisks.push({
                id: key,
                storage: storageName,
                size: sizeGB,
                format: formatMatch ? formatMatch[1] : undefined,
                isLocal
              })
            }
          }
        }
        
        setVmDisks(foundDisks)
        
        // Also get CPU type
        const cpuConfig = config.cpu || ''
        const cpuTypeMatch = cpuConfig.match(/^([^,]+)/)
        if (cpuTypeMatch) {
          setVmCpuType(cpuTypeMatch[1])
        } else if (vmType === 'lxc') {
          setVmCpuType('host')
        }
      } catch (e) {
        if (cancelled) return
        console.error('Error loading VM config:', e)
        setVmDisks([])
      }
    }
    
    void loadVmConfig()
    return () => { cancelled = true }
  }, [open, connId, vmid, currentNode, vmType])
  
  // ========== LOAD HA STATUS ==========
  useEffect(() => {
    if (!open || !connId || !vmid) return
    
    let cancelled = false
    const loadHaStatus = async () => {
      setHaLoading(true)
      
      try {
        const res = await fetch(`/api/v1/connections/${encodeURIComponent(connId)}/ha`)
        if (cancelled) return
        
        if (!res.ok) {
          setIsHaManaged(false)
          return
        }
        
        const json = await res.json()
        if (cancelled) return
        const resources = json.data?.resources || []

        setHaRules(Array.isArray(json.data?.rules) ? json.data.rules : [])
        setHaStatusEntries(Array.isArray(json.data?.status) ? json.data.status : [])

        // Chercher si cette VM est dans les ressources HA
        // Le format du sid est "vm:VMID" ou "ct:VMID"
        const haResource = resources.find((r: any) => r.sid === vmSid)

        if (haResource) {
          setIsHaManaged(true)
          setHaState(haResource.state || 'unknown')
          setHaGroup(haResource.group || '')
        } else {
          setIsHaManaged(false)
          setHaState('')
          setHaGroup('')
        }
      } catch (e) {
        if (cancelled) return
        console.error('Error loading HA status:', e)
        setIsHaManaged(false)
      } finally {
        if (!cancelled) setHaLoading(false)
      }
    }
    
    void loadHaStatus()
    return () => { cancelled = true }
  }, [open, connId, vmid, vmType])
  
  // ========== LOCAL MIGRATION: Load storages for selected node ==========
  useEffect(() => {
    if (!open || !connId || !selectedNode || activeTab !== 0) {
      setStorages([])
      return
    }
    
    let cancelled = false
    const loadStorages = async () => {
      setStoragesLoading(true)
      
      try {
        const res = await fetch(`/api/v1/connections/${encodeURIComponent(connId)}/nodes/${encodeURIComponent(selectedNode)}/storages`)
        const json = await res.json()
        if (cancelled) return
        
        if (json.data && Array.isArray(json.data)) {
          const diskStorages = json.data
            .filter((s: StorageInfo) => {
              const content = s.content || ''
              return content.includes('images') || content.includes('rootdir')
            })
            .map((s: StorageInfo) => ({
              storage: s.storage,
              type: s.type,
              avail: s.avail,
              total: s.total,
              shared: s.shared,
              content: s.content
            }))
          
          setStorages(diskStorages)
        }
      } catch (e) {
        if (cancelled) return
        console.error('Error loading storages:', e)
        setStorages([])
      } finally {
        if (!cancelled) setStoragesLoading(false)
      }
    }
    
    void loadStorages()
    setSelectedStorage('__current__')
    return () => { cancelled = true }
  }, [open, connId, selectedNode, activeTab])
  
  // ========== CROSS-CLUSTER: Load available connections ==========
  useEffect(() => {
    if (!open || activeTab !== 1) return
    
    let cancelled = false
    const loadConnections = async () => {
      setRemoteConnectionsLoading(true)
      
      try {
        // Only fetch PVE connections (not PBS)
        const res = await fetch('/api/v1/connections?type=pve')
        const json = await res.json()
        if (cancelled) return
        
        if (json.data && Array.isArray(json.data)) {
          // Check if source connection has SSH enabled
          const sourceConn = json.data.find((c: any) => c.id === connId)
          if (sourceConn) setSourceSSHEnabled(!!sourceConn.sshEnabled && !!sourceConn.sshConfigured)

          // Filter out current connection and ensure only PVE type
          const otherConnections = json.data
            .filter((c: any) => c.id !== connId && c.type === 'pve')
            .map((c: any) => ({
              id: c.id,
              name: c.name || c.baseUrl,
              host: c.baseUrl,
              status: c.status || 'unknown',
              isCluster: (c.hosts?.length || 0) > 1
            }))

          setRemoteConnections(otherConnections)
        }
      } catch (e) {
        if (cancelled) return
        console.error('Error loading connections:', e)
        setRemoteConnections([])
      } finally {
        if (!cancelled) setRemoteConnectionsLoading(false)
      }
    }
    
    void loadConnections()
    return () => { cancelled = true }
  }, [open, activeTab, connId])
  
  // ========== CROSS-CLUSTER: Load nodes from selected remote connection ==========
  useEffect(() => {
    if (!open || !selectedRemoteConn || activeTab !== 1) {
      setRemoteNodes([])
      return
    }
    
    let cancelled = false
    const loadRemoteNodes = async () => {
      setRemoteNodesLoading(true)
      
      try {
        const res = await fetch(`/api/v1/connections/${encodeURIComponent(selectedRemoteConn)}/nodes`)
        const json = await res.json()
        if (cancelled) return
        
        if (json.data && Array.isArray(json.data)) {
          const availableNodes = json.data
            .filter((n: any) => n.status === 'online' && n.hastate !== 'maintenance')
            .map((n: NodeInfo) => ({
              node: n.node,
              status: n.status,
              cpu: n.cpu,
              maxcpu: n.maxcpu,
              mem: n.mem,
              maxmem: n.maxmem
            }))

          setRemoteNodes(availableNodes)

          if (availableNodes.length > 0) {
            setSelectedRemoteNode(availableNodes[0].node)
          }
        }
      } catch (e) {
        if (cancelled) return
        console.error('Error loading remote nodes:', e)
        setRemoteNodes([])
      } finally {
        if (!cancelled) setRemoteNodesLoading(false)
      }
    }
    
    void loadRemoteNodes()
    return () => { cancelled = true }
  }, [open, selectedRemoteConn, activeTab])
  
  // ========== CROSS-CLUSTER: Load storages and bridges from remote node ==========
  useEffect(() => {
    if (!open || !selectedRemoteConn || !selectedRemoteNode || activeTab !== 1) {
      setRemoteStorages([])
      setRemoteBridges([])
      return
    }
    
    let cancelled = false
    const loadRemoteResources = async () => {
      setRemoteStoragesLoading(true)
      setRemoteBridgesLoading(true)
      setSelectedRemoteStorage('')
      setSelectedRemoteBridge('')
      
      try {
        // Load storages
        const storageRes = await fetch(`/api/v1/connections/${encodeURIComponent(selectedRemoteConn)}/nodes/${encodeURIComponent(selectedRemoteNode)}/storages`)
        const storageJson = await storageRes.json()
        if (cancelled) return
        
        if (storageJson.data && Array.isArray(storageJson.data)) {
          const diskStorages = storageJson.data
            .filter((s: StorageInfo) => {
              const content = s.content || ''
              return content.includes('images') || content.includes('rootdir')
            })
          setRemoteStorages(diskStorages)
          
          if (diskStorages.length > 0 && !selectedRemoteStorage) {
            setSelectedRemoteStorage(diskStorages[0].storage)
          }
        }
        
        // Load network bridges
        const networkRes = await fetch(`/api/v1/connections/${encodeURIComponent(selectedRemoteConn)}/nodes/${encodeURIComponent(selectedRemoteNode)}/network`)
        const networkJson = await networkRes.json()
        if (cancelled) return
        
        if (networkJson.data && Array.isArray(networkJson.data)) {
          const bridges = networkJson.data
            .filter((n: any) => n.type === 'bridge' || n.type === 'OVSBridge')
            .map((n: any) => n.iface)
          setRemoteBridges(bridges)
          
          if (bridges.length > 0 && !selectedRemoteBridge) {
            // Default to vmbr0 if exists
            setSelectedRemoteBridge(bridges.includes('vmbr0') ? 'vmbr0' : bridges[0])
          }
        }
      } catch (e) {
        if (cancelled) return
        console.error('Error loading remote resources:', e)
      } finally {
        if (!cancelled) {
          setRemoteStoragesLoading(false)
          setRemoteBridgesLoading(false)
        }
      }
    }
    
    void loadRemoteResources()
    return () => { cancelled = true }
  }, [open, selectedRemoteConn, selectedRemoteNode, activeTab])

  // ========== CROSS-CLUSTER: move without copy (ui#1460) ==========
  // Asked once per target node: the proof allocates a 4 MiB probe volume on
  // each storage of the guest, so it never runs on a preflight refresh.
  const sharedStorageKey = open && activeTab === 1 && crossClusterAvailable && selectedRemoteConn && selectedRemoteNode
    ? `${selectedRemoteConn}|${selectedRemoteNode}`
    : null

  useEffect(() => {
    if (!sharedStorageKey) return

    let cancelled = false

    void fetch(
      `/api/v1/connections/${encodeURIComponent(connId)}/guests/${vmType}/${encodeURIComponent(currentNode)}/${encodeURIComponent(vmid)}/remote-migrate/shared-storage`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetConnectionId: selectedRemoteConn, targetNode: selectedRemoteNode }),
      },
    )
      .then(async res => (res.ok ? ((await res.json()) as SharedStorageAnswer) : null))
      .catch(() => null)
      .then(answer => {
        if (!cancelled) setSharedStorage({ key: sharedStorageKey, answer })
      })

    return () => { cancelled = true }
  }, [sharedStorageKey, connId, vmType, currentNode, vmid, selectedRemoteConn, selectedRemoteNode])

  const sharedAnswer = sharedStorage && sharedStorage.key === sharedStorageKey ? sharedStorage.answer : null
  const startOnTarget = startChoice ?? (vmStatus === 'running')
  const handoverEligible = !!sharedAnswer?.eligible
  const handover = handoverMode && handoverEligible
  const crossClusterSubmitIcon = handover ? 'ri-links-line' : 'ri-global-line'
  const handoverMapping = (sharedAnswer?.storages || [])
    .filter(p => p.ok && p.target)
    .map(p => `${p.storage} \u2192 ${p.target}`)
    .join(', ')
  const handoverCaption = handoverEligible
    ? handoverMapping
    : (sharedAnswer?.reasons || [])
        .map(code => t(`hardware.crossCluster.handover.${HANDOVER_REASON_KEY[code] || 'reasonStorage'}`, {
          keys: (sharedAnswer?.blockers || []).join(', '),
          storages: (sharedAnswer?.storages || []).filter(p => !p.ok).map(p => p.storage).join(', '),
        }))
        .join(' \u00b7 ')
  
  // Helper functions
  const getRecommendedNode = (nodeList: NodeInfo[]): NodeInfo => {
    return nodeList.reduce((best, current) => {
      const bestScore = calculateNodeScore(best)
      const currentScore = calculateNodeScore(current)
      return currentScore > bestScore ? current : best
    }, nodeList[0])
  }
  
  const calculateNodeScore = (node: NodeInfo): number => {
    const cpuFree = node.maxcpu ? (1 - (node.cpu || 0)) * 100 : 50
    const memFree = node.maxmem && node.mem ? ((node.maxmem - node.mem) / node.maxmem) * 100 : 50
    return cpuFree * 0.4 + memFree * 0.6
  }
  
  
  const formatCpu = (cpu?: number): string => {
    if (cpu === undefined) return '—'
    return `${(cpu * 100).toFixed(0)}%`
  }
  
  const getMemoryPercent = (node: NodeInfo): number => {
    if (!node.maxmem || !node.mem) return 0
    return (node.mem / node.maxmem) * 100
  }
  
  const getCpuPercent = (node: NodeInfo): number => {
    return (node.cpu || 0) * 100
  }
  
  const isRecommended = (node: NodeInfo): boolean => {
    if (nodes.length === 0) return false

    // Ne jamais recommander un nœud que le HA manager refusera
    const eligible = nodes.filter(n => !(affinityConflictsByNode.get(n.node) || []).some(p => p.running))
    const pool = eligible.length > 0 ? eligible : nodes

    return getRecommendedNode(pool).node === node.node
  }
  
  // ========== LOCAL MIGRATION: what PVE does with the target storage (#1402) ==========
  // PVE drops a target storage without a word for an HA-managed guest and for
  // replicated volumes. Asked only once a storage other than the current one is
  // picked. The answer is stored with the request it belongs to; until it
  // lands the migration waits, and a failed check leaves it to the route.
  const storagePlanUrl = open && activeTab === 0 && connId && selectedNode && effectiveTargetStorage
    ? `/api/v1/connections/${encodeURIComponent(connId)}/guests/${vmType}/${encodeURIComponent(currentNode)}/${encodeURIComponent(vmid)}/migrate/storage-check?target=${encodeURIComponent(selectedNode)}&targetstorage=${encodeURIComponent(effectiveTargetStorage)}`
    : null
  const [storagePlanAnswer, setStoragePlanAnswer] = useState<{ url: string; plan: TargetStoragePlan | null } | null>(null)

  useEffect(() => {
    if (!storagePlanUrl) return

    let cancelled = false

    void fetch(storagePlanUrl)
      .then(async res => (res.ok ? (await res.json())?.data ?? null : null))
      .catch(() => null)
      .then((plan: TargetStoragePlan | null) => {
        if (!cancelled) setStoragePlanAnswer({ url: storagePlanUrl, plan })
      })

    return () => { cancelled = true }
  }, [storagePlanUrl])

  const storagePlanPending = !!storagePlanUrl && storagePlanAnswer?.url !== storagePlanUrl
  const storagePlan: TargetStoragePlan | null =
    storagePlanUrl && storagePlanAnswer?.url === storagePlanUrl ? storagePlanAnswer.plan : null
  const storagePlanBlocked = storagePlan?.kind === 'blocked'

  // Handle local migration
  const handleLocalMigrate = async () => {
    if (!selectedNode) {
      setError(t('hardware.selectDestinationNode'))
      return
    }
    
    setMigrating(true)
    setError(null)
    
    try {
      await onMigrate(
        selectedNode,
        onlineMigration,
        effectiveTargetStorage,
        hasLocalDisks,
        storagePlan?.kind === 'move-first' ? storagePlan.disks.map(d => d.id) : undefined,
      )
      onClose()
    } catch (e: any) {
      setError(e.message || t('hardware.migrationError'))
    } finally {
      setMigrating(false)
    }
  }
  
  // Handle cross-cluster migration
  const handleCrossClusterMigrate = async () => {
    if (!selectedRemoteConn || !selectedRemoteNode || (!handover && !selectedRemoteStorage) || !selectedRemoteBridge) {
      setError('Please fill all required fields')
      return
    }
    
    if (!onCrossClusterMigrate) {
      setError('Cross-cluster migration is not configured')
      return
    }
    
    setMigrating(true)
    setError(null)
    
    try {
      if (handover) {
        await onCrossClusterMigrate({
          targetConnectionId: selectedRemoteConn,
          targetNode: selectedRemoteNode,
          targetStorage: '',
          targetBridge: selectedRemoteBridge,
          online: false,
          deleteSource: false,
          handover: true,
          start: startOnTarget,
        })
        onClose()
        return
      }
      await onCrossClusterMigrate({
        targetConnectionId: selectedRemoteConn,
        targetNode: selectedRemoteNode,
        targetVmid: targetVmid ? Number(targetVmid) : undefined,
        targetStorage: selectedRemoteStorage,
        targetBridge: selectedRemoteBridge,
        online: onlineMigration && vmStatus === 'running',
        deleteSource: deleteSourceAfter,
        bwlimit: bwLimit ? Number(bwLimit) : undefined,
        restore: capturedSomething && restoreEnabled
          ? {
              capture: prereqCapture as CcmPrereqCapture,
              restoreHa: !!prereqCapture?.ha,
              haState: restoreHaState || undefined,
              restoreReplication:
                canRecreateReplication &&
                (prereqCapture?.replication.length ?? 0) > 0 &&
                !!restoreReplTarget,
              replicationTarget: restoreReplTarget || undefined,
              replicationSchedule: restoreReplSchedule || undefined,
              replicationRate: restoreReplRate === '' ? undefined : Number(restoreReplRate),
              rollbackOnFailure: true,
            }
          : capturedSomething
            ? { capture: prereqCapture as CcmPrereqCapture, restoreHa: false, restoreReplication: false, rollbackOnFailure: true }
            : undefined,
      })
      onClose()
    } catch (e: any) {
      setError(e.message || 'Cross-cluster migration failed')
    } finally {
      setMigrating(false)
    }
  }
  
  // Validate cross-cluster migration compatibility
  const validateCrossClusterMigration = async (): Promise<ValidationIssue[] | null> => {
    if (!selectedRemoteConn || !selectedRemoteNode || (!handover && !selectedRemoteStorage) || !selectedRemoteBridge) {
      return null
    }

    setValidationLoading(true)
    setValidationIssues([])
    let issues: ValidationIssue[] | null = null
    
    try {
      const res = await fetch(
        `/api/v1/connections/${encodeURIComponent(connId)}/guests/${vmType}/${encodeURIComponent(currentNode)}/${encodeURIComponent(vmid)}/remote-migrate/check`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(handover
            ? { targetConnectionId: selectedRemoteConn, targetNode: selectedRemoteNode, targetBridge: selectedRemoteBridge, handover: true }
            : {
                targetConnectionId: selectedRemoteConn,
                targetNode: selectedRemoteNode,
                targetStorage: selectedRemoteStorage,
                targetBridge: selectedRemoteBridge,
                targetVmid: targetVmid || undefined,
                // Without SSH on the source, the task deletes it and the check
                // tells whether its backup jobs can be cleaned afterwards.
                deleteSource: deleteSourceAfter,
              })
        }
      )
      
      if (res.ok) {
        const data = await res.json()
        issues = data.issues || []
        setValidationIssues(data.issues || [])
        if (!(data.issues || []).some((issue: ValidationIssue) => issue.code === 'REPLICATION_CONFIGURED')) {
          setPrereqPendingJobs(prev => prev.length > 0 ? [] : prev)
        }
        setValidationDone(true)
      }
    } catch (e) {
      console.error('Validation failed:', e)
    } finally {
      setValidationLoading(false)
    }

    return issues
  }
  
  // Auto-validate when all required fields are filled
  useEffect(() => {
    if (activeTab === 1 && selectedRemoteConn && selectedRemoteNode && (handover || selectedRemoteStorage) && selectedRemoteBridge) {
      setValidationDone(false)
      const timer = setTimeout(() => {
        void validateCrossClusterMigration()
      }, 500) // Debounce
      return () => clearTimeout(timer)
    }
  }, [activeTab, selectedRemoteConn, selectedRemoteNode, selectedRemoteStorage, selectedRemoteBridge, targetVmid, handover, deleteSourceAfter])
  
  const isVmRunning = vmStatus === 'running'
  // A running container cannot move live: PVE restarts it on the target.
  const isContainer = vmType === 'lxc'
  const onlineCaption = (liveText: string, stoppedText: string) => {
    if (!isVmRunning) return isContainer ? t('hardware.crossCluster.ctStopped') : stoppedText

    return isContainer ? t('hardware.restartMigrationDesc') : liveText
  }

  // ========== LOCAL MIGRATION: snapshots holding local disks (#1027) ==========
  // Asked once a target is picked (replication to that node lifts the live
  // block) and again after a deletion. The answer is stored with the request it
  // belongs to, so a node or storage switch reads as unknown until its own
  // answer lands. Unknown never blocks: the migrate route checks again.
  const [snapshotCheck, setSnapshotCheck] = useState<{ key: string; live: SnapshotMigrationBlocker[]; offline: SnapshotMigrationBlocker[] } | null>(null)
  const [snapshotCheckRound, setSnapshotCheckRound] = useState(0)
  const snapshotCheckUrl = open && activeTab === 0 && connId && selectedNode
    ? `/api/v1/connections/${encodeURIComponent(connId)}/guests/${vmType}/${encodeURIComponent(currentNode)}/${encodeURIComponent(vmid)}/migrate/snapshot-check?target=${encodeURIComponent(selectedNode)}${effectiveTargetStorage ? `&targetstorage=${encodeURIComponent(effectiveTargetStorage)}` : ''}`
    : null
  const snapshotCheckKey = snapshotCheckUrl ? `${snapshotCheckUrl}#${snapshotCheckRound}` : null

  useEffect(() => {
    if (!snapshotCheckUrl || !snapshotCheckKey) return

    let cancelled = false

    fetch(snapshotCheckUrl)
      .then(async res => {
        if (!res.ok) return
        const json = await res.json()
        if (!cancelled && json?.data) {
          setSnapshotCheck({ key: snapshotCheckKey, live: json.data.live || [], offline: json.data.offline || [] })
        }
      })
      .catch(() => { /* unknown: left to the migrate route */ })

    return () => { cancelled = true }
  }, [snapshotCheckUrl, snapshotCheckKey])

  // PVE migrates a running VM live whatever the checkbox says: without
  // online=1 it refuses it outright. LXC has no live mode.
  const snapshotBlockers = snapshotCheck && snapshotCheck.key === snapshotCheckKey
    ? (vmType === 'qemu' && isVmRunning ? snapshotCheck.live : snapshotCheck.offline)
    : []



  const selectedRemoteStorageType = remoteStorages.find(s => s.storage === selectedRemoteStorage)?.type
  const canRecreateReplication =
    storageSupportsReplication(selectedRemoteStorageType) && remoteNodes.length > 1

  const capturedSomething = !!prereqCapture && (
    !!prereqCapture.ha || prereqCapture.replication.length > 0
  )

  useEffect(() => {
    setRestoreReplTarget(remoteNodes.find(n => n.node !== selectedRemoteNode)?.node || '')
  }, [selectedRemoteNode, remoteNodes])

  // HA, replication and snapshots belong to the SOURCE guest, so they are read
  // as soon as the tab opens. Waiting for a cluster, node, storage and bridge to
  // be picked before saying the migration is impossible anyway is backwards.
  const loadSourcePrereqs = useCallback(async () => {
    if (!connId || vmType !== 'qemu') return
    try {
      const res = await fetch(
        `/api/v1/connections/${encodeURIComponent(connId)}/guests/${vmType}/${encodeURIComponent(currentNode)}/${encodeURIComponent(vmid)}/remote-migrate/prepare`,
      )
      if (!res.ok) return
      const data = await res.json()
      setSourcePrereqs({
        ha: data?.ha ?? null,
        replication: Array.isArray(data?.replication) ? data.replication : [],
        snapshots: Array.isArray(data?.snapshots) ? data.snapshots : [],
        siteRecoveryJobs: Array.isArray(data?.siteRecoveryJobs) ? data.siteRecoveryJobs : [],
      })
    } catch {
      // Best effort: the full preflight reports these too once a target is set.
    }
  }, [connId, vmType, currentNode, vmid])

  useEffect(() => {
    if (!open || activeTab !== 1) return
    void loadSourcePrereqs()
  }, [open, activeTab, loadSourcePrereqs])

  const runPrepare = async (payload: {
    removeHa?: boolean
    removeReplication?: boolean
    removeSnapshots?: string[]
  }) => {
    // With a target known, the route clears nothing for a migration Proxmox VE
    // would refuse (9.3 source, older target).
    const target = selectedRemoteConn && selectedRemoteNode
      ? { connectionId: selectedRemoteConn, node: selectedRemoteNode }
      : undefined
    setPrereqBusy(true)
    setPrereqError(null)
    try {
      const res = await fetch(
        `/api/v1/connections/${encodeURIComponent(connId)}/guests/${vmType}/${encodeURIComponent(currentNode)}/${encodeURIComponent(vmid)}/remote-migrate/prepare`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(target ? { ...payload, target } : payload),
        },
      )
      const data = await res.json().catch(() => ({}))

      // A partial failure still returns the capture: keep it, it is the only way
      // back to the pre-migration state.
      if (data?.capture) {
        setPrereqCapture(prev => mergeCapture(prev, data.capture))
        if (data.capture.ha?.state && !restoreHaState) setRestoreHaState(data.capture.ha.state)
      }
      setPrereqPendingJobs(data?.pending?.replicationJobs || [])

      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`)

      if (data?.cleared?.ha) setIsHaManaged(false)

      // Refresh both views: the source-only read drives the rows before a target
      // is picked, the preflight once one is.
      await Promise.all([loadSourcePrereqs(), validateCrossClusterMigration()])
    } catch (e: any) {
      setPrereqError(e?.message || String(e))
    } finally {
      setPrereqBusy(false)
    }
  }

  // One action per row rather than a single "clear everything" button: the
  // grouped button needed an explanatory banner of its own, and a row already
  // says which prerequisite it is about.
  const handleRemoveHa = () => runPrepare({ removeHa: true })
  const handleRemoveReplication = () => runPrepare({ removeReplication: true })

  const handleDeleteSnapshots = async () => {
    await runPrepare({ removeSnapshots: snapshotNames })
    setSnapshotConfirmOpen(false)
  }


  // The same rows the preflight would produce, built from the source-only read
  // so they can be shown and acted on before a target exists.
  const sourceIssues = useMemo<ValidationIssue[]>(() => {
    if (!sourcePrereqs) return []
    const rows: ValidationIssue[] = []

    if (sourcePrereqs.ha) {
      rows.push({
        type: 'error',
        code: 'HA_ENABLED',
        message: '',
        remediation: {
          kind: 'ha',
          sid: sourcePrereqs.ha.sid,
          state: sourcePrereqs.ha.state,
          group: sourcePrereqs.ha.group,
          reversible: true,
        },
      })
    }
    if (sourcePrereqs.replication.length > 0) {
      rows.push({
        type: 'error',
        code: 'REPLICATION_CONFIGURED',
        message: '',
        remediation: {
          kind: 'replication',
          jobs: sourcePrereqs.replication.map(job => ({ id: job.id, target: job.target, schedule: job.schedule })),
          reversible: true,
        },
      })
    }
    // Without copy the snapshots move along with the guest.
    if (sourcePrereqs.snapshots.length > 0 && !handover) {
      rows.push({
        type: 'error',
        code: 'SNAPSHOTS_PRESENT',
        message: '',
        remediation: { kind: 'snapshots', names: sourcePrereqs.snapshots, reversible: false },
      })
    }
    for (const job of sourcePrereqs.siteRecoveryJobs) {
      // ⛔ No remediation on purpose: a Site Recovery job can cover several
      // guests, so it must never be cleared on this one's behalf.
      rows.push({ type: 'warning', code: 'SITE_RECOVERY_JOB', message: '', siteRecovery: job })
    }

    return rows
  }, [sourcePrereqs, handover])

  // Errors before warnings, order otherwise preserved (Array.sort is stable).
  const orderedIssues = useMemo(() => {
    // The SSH alert at the top of the tab already says the source stays locked.
    const list = (validationDone ? validationIssues : sourceIssues).filter(i => i.code !== 'SOURCE_STAYS_LOCKED')

    return [...list].sort((a, b) => (a.type === b.type ? 0 : a.type === 'error' ? -1 : 1))
  }, [validationDone, validationIssues, sourceIssues])

  // Gated on the rows actually SHOWN, not on the preflight list alone. The
  // source-only read can hold blockers before the preflight has ever run, and
  // the preflight clears its list while re-running, which briefly re-enabled the
  // button under the user's cursor with every blocker still in place.
  const hasValidationErrors =
    orderedIssues.some(i => i.type === 'error') || prereqPendingJobs.length > 0
  const tunnelBlocked = orderedIssues.some(i => i.code === 'TARGET_TUNNEL_TOO_OLD')

  // Must come from the SAME list the rows are built from: before the preflight
  // has run the rows come from the source-only read, and deriving the names from
  // the preflight list instead opened the confirmation with nothing in it.
  const snapshotNames = useMemo(() => {
    const remediation = orderedIssues.find(i => i.remediation?.kind === 'snapshots')?.remediation

    return remediation?.kind === 'snapshots' ? remediation.names : []
  }, [orderedIssues])

  const replicationPending = prereqPendingJobs.length > 0

  const checkLabel = (issue: ValidationIssue) => {
    const slug = CHECK_LABEL_SLUG[issue.code]

    return slug ? t(`hardware.crossCluster.prereq.check.${slug}`) : undefined
  }

  // A replication job PVE is still clearing in the background reads as busy,
  // not as a failure: it lifts on its own within about a minute.
  const checkSeverity = (issue: ValidationIssue): CheckRowSeverity =>
    issue.code === 'REPLICATION_CONFIGURED' && replicationPending ? 'busy' : issue.type

  /**
   * A row already names its domain, so the detail carries the actual values
   * rather than a sentence repeating the label. The route's full wording stays
   * in the tooltip.
   */
  const checkDetail = (issue: ValidationIssue) => {
    const remediation = issue.remediation

    if (remediation?.kind === 'replication') {
      if (replicationPending) {
        return t('hardware.crossCluster.prereq.replicationPending', { jobs: prereqPendingJobs.join(', ') })
      }

      return remediation.jobs.map(job => `${job.id} \u2192 ${job.target}`).join(', ')
    }

    if (remediation?.kind === 'snapshots') return remediation.names.join(', ')

    const job = issue.siteRecovery
    if (job) {
      return job.otherVmids.length > 0
        ? t('hardware.crossCluster.prereq.siteRecoveryShared', { name: job.name, count: job.otherVmids.length })
        : t('hardware.crossCluster.prereq.siteRecoveryOnly', { name: job.name })
    }

    if (remediation?.kind === 'ha') {
      const group = remediation.group || haGroup

      return [
        remediation.state,
        group ? t('hardware.crossCluster.prereq.check.inGroup', { group }) : '',
      ].filter(Boolean).join(' ')
    }

    if (issue.code === 'SSH_REQUIRED') {
      return t(issue.context?.side === 'target' ? 'hardware.crossCluster.prereq.detail.sshTarget' : 'hardware.crossCluster.prereq.detail.sshSource')
    }

    const key = CHECK_DETAIL_KEY[issue.code]
    if (key && issue.context) {
      // A route sent from an older build has the code but not the values: keep
      // its sentence rather than rendering a message with holes in it.
      try {
        return t(`hardware.crossCluster.prereq.detail.${key}`, issue.context)
      } catch {
        return issue.message
      }
    }

    return issue.message
  }

  const checkTooltip = (issue: ValidationIssue) => {
    const job = issue.siteRecovery
    if (job) {
      if (job.otherVmids.length > 0) {
        return t('hardware.crossCluster.prereq.siteRecoveryHintShared', { vmids: job.otherVmids.join(', ') })
      }

      return job.byTag
        ? t('hardware.crossCluster.prereq.siteRecoveryHintTag')
        : t('hardware.crossCluster.prereq.siteRecoveryHint')
    }

    return [issue.message, issue.details].filter(Boolean).join(' ')
  }

  const prereqButton = (label: string, onClick: () => void, destructive: boolean) => (
    <Button
      size="small"
      // Outlined, never contained: a solid button on every row outweighed the
      // dialog's own primary action at the bottom.
      variant="outlined"
      color={destructive ? 'error' : 'primary'}
      onClick={onClick}
      disabled={prereqBusy || shutdownBusy || validationLoading}
      startIcon={prereqBusy || shutdownBusy ? <CircularProgress size={12} /> : undefined}
      sx={{ height: 24, fontSize: '0.7rem', textTransform: 'none', whiteSpace: 'nowrap', minWidth: 'auto', px: 1.25, flexShrink: 0 }}
    >
      {label}
    </Button>
  )

  // The fix for a VMID already taken on the target sits on the row that reports
  // it (#1392): one click asks the target for its next free ID, fills the field
  // and opens the advanced options so the chosen ID stays visible. The preflight
  // then re-runs on its own with that ID.
  const [nextVmidBusy, setNextVmidBusy] = useState(false)
  const handleUseNextFreeVmid = async () => {
    if (!selectedRemoteConn) return
    setNextVmidBusy(true)
    setPrereqError(null)
    try {
      const res = await fetch(`/api/v1/connections/${encodeURIComponent(selectedRemoteConn)}/cluster/nextid`)
      const json = await res.json().catch(() => ({}))
      const next = Number(json?.data)
      if (!res.ok || !Number.isInteger(next) || next <= 0) throw new Error(json?.error || `HTTP ${res.status}`)
      setTargetVmid(next)
      setShowAdvanced(true)
    } catch (e: any) {
      setPrereqError(e?.message || t('common.error'))
    } finally {
      setNextVmidBusy(false)
    }
  }

  // The move without copy needs a stopped guest: shut it down from its row,
  // then re-run the preflight until Proxmox reports it stopped (3 min at most).
  const handleShutdown = async () => {
    setShutdownBusy(true)
    setPrereqError(null)
    try {
      const res = await fetch(
        `/api/v1/connections/${encodeURIComponent(connId)}/guests/${vmType}/${encodeURIComponent(currentNode)}/${encodeURIComponent(vmid)}/shutdown`,
        { method: 'POST' },
      )
      if (!res.ok) {
        const json = await res.json().catch(() => ({}))
        throw new Error(json?.error || `HTTP ${res.status}`)
      }
      const waitStopped = async (attemptsLeft: number): Promise<void> => {
        const issues = await validateCrossClusterMigration()
        if (attemptsLeft <= 1 || (issues && !issues.some(i => i.code === 'GUEST_RUNNING'))) return
        await new Promise(resolve => setTimeout(resolve, 3_000))

        return waitStopped(attemptsLeft - 1)
      }
      await waitStopped(60)
    } catch (e: any) {
      setPrereqError(e?.message || String(e))
    } finally {
      setShutdownBusy(false)
    }
  }

  const checkAction = (issue: ValidationIssue) => {
    if (issue.remediation?.kind === 'shutdown') {
      return prereqButton(t('hardware.crossCluster.handover.shutdown'), handleShutdown, false)
    }
    // Without copy the guest keeps its VMID: no other ID to offer.
    if (issue.code === 'VMID_EXISTS_ON_TARGET' && !handover) {
      return (
        <Button
          size="small"
          variant="outlined"
          onClick={handleUseNextFreeVmid}
          disabled={nextVmidBusy || validationLoading}
          startIcon={nextVmidBusy ? <CircularProgress size={12} /> : undefined}
          data-testid="ccm-use-next-vmid"
          sx={{ height: 24, fontSize: '0.7rem', textTransform: 'none', whiteSpace: 'nowrap', minWidth: 'auto', px: 1.25, flexShrink: 0 }}
        >
          {t('hardware.crossCluster.useNextFreeVmid')}
        </Button>
      )
    }

    const remediation = issue.remediation
    // A container's prerequisites are removed from the container itself: the
    // row names them, ProxCenter does not clear them (roadmap#294).
    if (!remediation || vmType === 'lxc') return null
    // Nothing is worth clearing for a migration the target would refuse.
    if (tunnelBlocked) return null

    if (remediation.kind === 'ha') {
      return prereqButton(t('hardware.crossCluster.prereq.removeHa'), handleRemoveHa, false)
    }
    if (remediation.kind === 'replication') {
      // Nothing to offer while PVE finishes its background removal.
      if (replicationPending) return null

      return prereqButton(
        t('hardware.crossCluster.prereq.removeReplication', { count: remediation.jobs.length }),
        handleRemoveReplication,
        false,
      )
    }

    // ⛔ Never deletes directly: snapshot deletion cannot be undone, so it always
    // goes through the confirmation that names every snapshot.
    return prereqButton(
      t('hardware.crossCluster.prereq.removeSnapshots', { count: remediation.names.length }),
      () => setSnapshotConfirmOpen(true),
      true,
    )
  }

  const validatePrereqsRef = useRef(validateCrossClusterMigration)
  useEffect(() => {
    validatePrereqsRef.current = validateCrossClusterMigration
  })

  // Keyed on the CONTENT of the pending list, not on the array identity: every
  // poll re-runs the preflight, which re-sets this state, and an identity dep
  // would tear the interval down and reset `attempts` on each pass, defeating
  // the cap and re-arming the poll forever.
  const prereqPendingKey = prereqPendingJobs.join(',')

  useEffect(() => {
    if (!open || !prereqPendingKey) return

    let attempts = 0
    let checking = false
    const interval = setInterval(async () => {
      if (checking) return
      checking = true
      attempts += 1
      if (attempts >= 12) clearInterval(interval)
      try {
        await validatePrereqsRef.current()
      } finally {
        checking = false
      }
    }, 10_000)

    return () => clearInterval(interval)
  }, [prereqPendingKey, open])
  
  return (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      <AppDialogTitle onClose={onClose} icon={<i className="ri-swap-box-line" style={{ fontSize: 22 }} />}>
        {t('hardware.migrateTitle', { vmName, vmid })}
      </AppDialogTitle>
      
      <Box sx={{ borderBottom: 1, borderColor: 'divider', px: 3 }}>
        {isCluster ? (
          <Tabs
            value={activeTab}
            onChange={(_, v) => setActiveTab(v)}
            sx={{
              minHeight: 42,
              '& .MuiTab-root': {
                minHeight: 42,
                textTransform: 'none',
                fontWeight: 500,
              }
            }}
          >
            <Tab
              icon={<i className="ri-server-line" style={{ fontSize: 16 }} />}
              iconPosition="start"
              label={t('hardware.localMigration')}
              sx={{ gap: 1 }}
            />
            <Tab
              icon={<i className="ri-global-line" style={{ fontSize: 16, opacity: crossClusterAvailable ? 1 : 0.4 }} />}
              iconPosition="start"
              label={
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, opacity: crossClusterAvailable ? 1 : 0.5 }}>
                  {t('hardware.crossCluster.tabLabel')}
                  {!crossClusterAvailable && (
                    <Chip
                      label="Enterprise"
                      size="small"
                      sx={{
                        height: 20,
                        fontSize: '0.65rem',
                        fontWeight: 600,
                        bgcolor: 'primary.main',
                        color: 'primary.contrastText'
                      }}
                    />
                  )}
                </Box>
              }
              sx={{ gap: 1 }}
              disabled={!onCrossClusterMigrate || !crossClusterAvailable}
            />
          </Tabs>
        ) : (
          /* Standalone: only cross-cluster migration available */
          <Box sx={{ py: 1.5, display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className="ri-global-line" style={{ fontSize: 18 }} />
            <Typography variant="subtitle2" fontWeight={600}>
              {t('hardware.crossCluster.tabLabel')}
            </Typography>
            {!crossClusterAvailable && (
              <Chip
                label="Enterprise"
                size="small"
                sx={{
                  height: 20,
                  fontSize: '0.65rem',
                  fontWeight: 600,
                  bgcolor: 'primary.main',
                  color: 'primary.contrastText'
                }}
              />
            )}
          </Box>
        )}
      </Box>
      
      <DialogContent sx={{ minHeight: 400 }}>
        {error && <Alert severity="error" sx={{ mb: 2 }}>{error}</Alert>}
        
        {/* ========== TAB 0: LOCAL MIGRATION ========== */}
        <TabPanel value={activeTab} index={0}>
          <Stack spacing={2}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              <Typography variant="body2" sx={{ opacity: 0.6 }}>{t('hardware.currentNode')}</Typography>
              <Box component="span" sx={{ position: 'relative', display: 'inline-flex', alignItems: 'center', width: 14, height: 14, flexShrink: 0 }}>
                <img src={isDark ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" width={14} height={14} style={{ opacity: 0.8 }} />
                <Box sx={{ position: 'absolute', bottom: -2, right: -2, width: 7, height: 7, borderRadius: '50%', bgcolor: 'success.main', border: '1.5px solid', borderColor: 'background.paper' }} />
              </Box>
              <Typography variant="body2" fontWeight={600}>{currentNode}</Typography>
            </Box>
            
            {/* Warning for local disks */}
            {hasLocalDisks && (
              <Alert severity="warning" icon={<i className="ri-alert-line" />}>
                <Typography variant="body2" fontWeight={600} sx={{ mb: 0.5 }}>
                  {t('hardware.localDiskMigration')}
                </Typography>
                {localDisks.map((disk, idx) => (
                  <Typography key={idx} variant="caption" component="div" sx={{ opacity: 0.9 }}>
                    {disk.storage}:{vmid}/{disk.id}{disk.format ? `.${disk.format}` : ''} ({disk.size.toFixed(2)} GiB)
                  </Typography>
                ))}
              </Alert>
            )}

            {/* roadmap#193: a migration never moves a disk off shared storage */}
            {sharedDisks.length > 0 && (
              <Alert severity="info" icon={<i className="ri-database-2-line" />} data-testid="migrate-shared-disks">
                <Typography variant="body2" fontWeight={600} sx={{ mb: 0.5 }}>
                  {t('hardware.sharedDisksStay')}
                </Typography>
                {sharedDisks.map(disk => (
                  <Typography key={disk.id} variant="caption" component="div" sx={{ opacity: 0.9 }}>
                    {disk.id}: {disk.storage} ({disk.size.toFixed(2)} GiB)
                  </Typography>
                ))}
              </Alert>
            )}
            
            <Typography variant="subtitle2">
              {t('hardware.selectDestinationNodeLabel')}
            </Typography>
            
            {nodesLoading ? (
              <Box sx={{ display: 'flex', justifyContent: 'center', py: 3 }}>
                <CircularProgress size={32} />
              </Box>
            ) : nodes.length === 0 ? (
              <Alert severity="warning">
                {t('hardware.noNodeAvailable')}
              </Alert>
            ) : (
              <Stack spacing={0.5}>
                {nodes.map((node) => {
                  const cpuPercent = getCpuPercent(node)
                  const memPercent = getMemoryPercent(node)
                  const recommended = isRecommended(node)

                  return (
                    <Box
                      key={node.node}
                      onClick={() => setSelectedNode(node.node)}
                      sx={{
                        px: 1.25,
                        py: 0.75,
                        border: '1px solid',
                        borderColor: selectedNode === node.node ? 'primary.main' : 'divider',
                        borderRadius: 1,
                        cursor: 'pointer',
                        bgcolor: selectedNode === node.node ? 'action.selected' : 'transparent',
                        '&:hover': { bgcolor: 'action.hover' },
                        display: 'flex',
                        alignItems: 'center',
                        gap: 1,
                      }}
                    >
                      <Box component="span" sx={{ position: 'relative', display: 'inline-flex', alignItems: 'center', width: 16, height: 16, flexShrink: 0 }}>
                        <img src={isDark ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" width={16} height={16} style={{ opacity: 0.8 }} />
                        <Box sx={{ position: 'absolute', bottom: -2, right: -2, width: 8, height: 8, borderRadius: '50%', bgcolor: node.status === 'online' ? 'success.main' : 'error.main', border: '1.5px solid', borderColor: 'background.paper' }} />
                      </Box>
                      <Typography variant="body2" fontWeight={600} sx={{ fontSize: 13, minWidth: 80, flexShrink: 0 }}>
                        {node.node}
                      </Typography>
                      {recommended && (
                        <Tooltip title={t('hardware.recommended')} arrow>
                          <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', color: '#ffc107' }}>
                            <i className="ri-star-fill" style={{ fontSize: 12 }} />
                          </Box>
                        </Tooltip>
                      )}
                      {(affinityConflictsByNode.get(node.node) || []).length > 0 && (
                        <Tooltip
                          title={t('hardware.haAffinity.nodeTooltip', {
                            peers: (affinityConflictsByNode.get(node.node) || []).map(p => p.sid).join(', ')
                          })}
                          arrow
                        >
                          <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', color: 'error.main' }}>
                            <i className="ri-shield-cross-line" style={{ fontSize: 12 }} />
                          </Box>
                        </Tooltip>
                      )}

                      <Box sx={{ ml: 'auto', display: 'flex', alignItems: 'center', gap: 1.5 }}>
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                          <Typography variant="caption" sx={{ fontSize: '0.6rem', opacity: 0.6 }}>CPU</Typography>
                          <Box sx={{ width: 48, height: 6, bgcolor: 'action.hover', borderRadius: 0, overflow: 'hidden' }}>
                            <Box sx={{ height: '100%', width: `${cpuPercent}%`, background: cpuPercent > 0 ? 'linear-gradient(90deg, #22c55e 0%, #eab308 50%, #ef4444 100%)' : 'transparent', backgroundSize: cpuPercent > 0 ? `${(100 / cpuPercent) * 100}% 100%` : '100% 100%' }} />
                          </Box>
                          <Typography variant="caption" sx={{ fontSize: '0.55rem', opacity: 0.5, minWidth: 22, textAlign: 'right' }}>{formatCpu(node.cpu)}</Typography>
                        </Box>
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                          <Typography variant="caption" sx={{ fontSize: '0.6rem', opacity: 0.6 }}>RAM</Typography>
                          <Box sx={{ width: 48, height: 6, bgcolor: 'action.hover', borderRadius: 0, overflow: 'hidden' }}>
                            <Box sx={{ height: '100%', width: `${memPercent}%`, background: memPercent > 0 ? 'linear-gradient(90deg, #22c55e 0%, #eab308 50%, #ef4444 100%)' : 'transparent', backgroundSize: memPercent > 0 ? `${(100 / memPercent) * 100}% 100%` : '100% 100%' }} />
                          </Box>
                          <Typography variant="caption" sx={{ fontSize: '0.55rem', opacity: 0.5, minWidth: 22, textAlign: 'right' }}>{Math.round(memPercent)}%</Typography>
                        </Box>
                      </Box>
                    </Box>
                  )
                })}
              </Stack>
            )}
            
            {/* Conflits d'affinité HA (PVE 9, règles « keep separated ») */}
            {selectedNodeConflicts.length > 0 && (
              <Alert
                severity={selectedNodeBlocked ? 'error' : 'warning'}
                icon={<i className="ri-shield-cross-line" />}
              >
                <Typography variant="body2" fontWeight={600} sx={{ mb: 0.5 }}>
                  {t('hardware.haAffinity.conflictTitle')}
                </Typography>
                {selectedNodeConflicts.map((peer) => (
                  <Typography key={peer.sid} variant="caption" component="div" sx={{ opacity: 0.9 }}>
                    {peer.running
                      ? t('hardware.haAffinity.conflictBlocked', { peer: peer.sid, node: selectedNode, rule: peer.rule })
                      : t('hardware.haAffinity.conflictStopped', { peer: peer.sid, node: selectedNode, rule: peer.rule })}
                  </Typography>
                ))}
              </Alert>
            )}

            {positiveAffinityPeers.length > 0 && (
              <Alert severity="info" icon={<i className="ri-links-line" />}>
                <Typography variant="caption">
                  {t('hardware.haAffinity.positiveInfo', { peers: positiveAffinityPeers.map(p => p.sid).join(', ') })}
                </Typography>
              </Alert>
            )}

            {/* Storage selector: only the local disks can land on it (roadmap#193) */}
            {nodes.length > 0 && selectedNode && hasLocalDisks && (
              <>
                <Box sx={{ display: 'flex', alignItems: 'baseline', gap: 1, mt: 2 }}>
                  <Typography variant="subtitle2">
                    {t('hardware.targetStorageLabel')}
                  </Typography>
                  <Typography variant="caption" color="text.secondary" noWrap>
                    {t('hardware.targetStorageLocalOnly')}
                  </Typography>
                </Box>

                {storagesLoading ? (
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 1 }}>
                    <CircularProgress size={16} />
                    <Typography variant="caption" color="text.secondary">
                      {t('hardware.loadingStorages')}
                    </Typography>
                  </Box>
                ) : (
                  <FormControl fullWidth size="small">
                    <Select
                      value={selectedStorage}
                      onChange={(e) => setSelectedStorage(e.target.value)}
                    >
                      <MenuItem value="__current__">
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                          <i className="ri-layout-line" style={{ fontSize: 16, opacity: 0.7 }} />
                          <Typography variant="body2">
                            {t('hardware.keepCurrentStorage', { storage: currentStorageNames.join(', ') || '...' })}
                          </Typography>
                        </Box>
                      </MenuItem>
                      
                      {storages.length > 0 && <Divider sx={{ my: 0.5 }} />}

                      {storages.map((storage) => {
                        const usedBytes = (storage.total || 0) - (storage.avail || 0)
                        const usagePercent = storage.total ? (usedBytes / storage.total) * 100 : 0
                        const usageColor = usagePercent > 90 ? '#ef4444' : usagePercent > 70 ? '#eab308' : '#22c55e'
                        const isCurrent = currentStorageNames.includes(storage.storage)

                        return (
                        <MenuItem key={storage.storage} value={storage.storage}>
                          <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%', gap: 2 }}>
                            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                              <i className="ri-hard-drive-2-line" style={{ fontSize: 16, opacity: 0.7 }} />
                              <Typography variant="body2">{storage.storage}</Typography>
                              {isCurrent && (
                                <Chip
                                  label={t('hardware.currentLabel')}
                                  size="small"
                                  color="info"
                                  variant="outlined"
                                  sx={{ height: 16, fontSize: '0.6rem' }}
                                />
                              )}
                              {!storage.shared && (
                                <Chip
                                  label="local"
                                  size="small"
                                  sx={{ height: 16, fontSize: '0.6rem', bgcolor: 'action.hover' }}
                                />
                              )}
                            </Box>
                            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
                              <Typography variant="caption" sx={{ fontSize: '0.55rem', opacity: 0.5, minWidth: 70, textAlign: 'right' }}>
                                {formatBytes(storage.avail)} free
                              </Typography>
                              <Box sx={{ width: 48, height: 4, bgcolor: 'action.hover', borderRadius: 0.5, overflow: 'hidden' }}>
                                <Box sx={{ height: '100%', width: `${usagePercent}%`, bgcolor: usageColor, borderRadius: 0.5 }} />
                              </Box>
                              <Typography variant="caption" sx={{ fontSize: '0.55rem', opacity: 0.5, minWidth: 22, textAlign: 'right' }}>{Math.round(usagePercent)}%</Typography>
                            </Box>
                          </Box>
                        </MenuItem>
                      )})}
                    </Select>
                  </FormControl>
                )}
              </>
            )}

            {/* #1402: PVE drops the target storage for an HA-managed guest and for replicated volumes */}
            {storagePlan?.kind === 'move-first' && effectiveTargetStorage && (
              <Alert severity="info" icon={<i className="ri-shield-check-line" />} data-testid="migrate-storage-move-first">
                <Typography variant="body2" fontWeight={600} sx={{ mb: 0.5 }}>
                  {t('hardware.targetStoragePlan.moveFirst', { storage: effectiveTargetStorage })}
                </Typography>
                {storagePlan.disks.map(disk => (
                  <Typography key={disk.id} variant="caption" component="div" sx={{ opacity: 0.9 }}>
                    {disk.id}: {disk.volid}
                  </Typography>
                ))}
                <Typography variant="caption" component="div" sx={{ opacity: 0.9, mt: 0.5 }}>
                  {t('hardware.targetStoragePlan.haIgnoresStorage')}
                </Typography>
              </Alert>
            )}
            {storagePlan?.kind === 'blocked' && effectiveTargetStorage && (
              <Alert severity="error" data-testid="migrate-storage-blocked">
                <Typography variant="body2" fontWeight={600} sx={{ mb: 0.5 }}>
                  {t(`hardware.targetStoragePlan.blocked.${storagePlan.reason}`, { storage: effectiveTargetStorage })}
                </Typography>
                {storagePlan.volids.map(volid => (
                  <Typography key={volid} variant="caption" component="div" sx={{ opacity: 0.9 }}>
                    {volid}
                  </Typography>
                ))}
                <Typography variant="caption" component="div" sx={{ opacity: 0.9, mt: 0.5 }}>
                  {t(`hardware.targetStoragePlan.remedy.${storagePlan.reason}`)}
                </Typography>
              </Alert>
            )}

            {/* #926: changes waiting for a restart may make PVE fail the live migration */}
            {open && activeTab === 0 && isVmRunning && (
              <PendingChangesWarning guests={[{ connId, node: currentNode, type: vmType, vmid, name: vmName }]} />
            )}

            {snapshotBlockers.length > 0 && (
              <DiskSnapshotRefsAlert
                snapshots={snapshotsToClear(snapshotBlockers)}
                mode="move"
                severity="error"
                message={
                  <>
                    <Typography variant="body2" fontWeight={600} sx={{ mb: 0.5 }}>
                      {t('hardware.snapshotMigration.title')}
                    </Typography>
                    {snapshotBlockers.map(b => (
                      <Typography key={b.volid} variant="caption" sx={{ display: 'block' }}>
                        {t(`hardware.snapshotMigration.reason.${b.reason}`, { volid: b.volid, snapshots: b.snapshots.join(', ') })}
                      </Typography>
                    ))}
                    {snapshotBlockers.every(b => b.reason === 'live') && (
                      <Typography variant="caption" sx={{ display: 'block', mt: 0.5 }}>
                        {t('hardware.snapshotMigration.offlineHint')}
                      </Typography>
                    )}
                  </>
                }
                vmKey={`${connId}:${vmType}:${currentNode}:${vmid}`}
                canDeleteSnapshots
                onDeleted={() => setSnapshotCheckRound(r => r + 1)}
              />
            )}

            {nodes.length > 0 && (
              <>
                <OnlineMigrationRow
                  testId="migrate-online-local"
                  checked={onlineMigration}
                  onChange={setOnlineMigration}
                  disabled={!isVmRunning}
                  restart={isContainer}
                  label={isContainer ? t('hardware.restartMigration') : t('hardware.onlineMigration')}
                  caption={onlineCaption(t('hardware.vmWillStayActive'), t('hardware.onlineOnlyFeature'))}
                />
              </>
            )}
          </Stack>
        </TabPanel>
        
        {/* ========== TAB 1: CROSS-CLUSTER MIGRATION ========== */}
        <TabPanel value={activeTab} index={1}>
          <Stack spacing={2.5}>
            {/* Warning: SSH not enabled on source, a kept source stays locked */}
            {sourceSSHEnabled === false && !handover && !deleteSourceAfter && (
              <Alert severity="info" icon={<i className="ri-information-line" />}>
                <Typography variant="body2" fontWeight={500} sx={{ mb: 0.5 }}>
                  {t('hardware.crossCluster.sshNotEnabled')}
                </Typography>
                <Typography variant="caption" sx={{ display: 'block' }}>
                  {t('hardware.crossCluster.sshNotEnabledDesc')}
                </Typography>
                <Typography variant="caption" component="code" sx={{ display: 'block', mt: 0.5, fontFamily: '"JetBrains Mono", monospace', bgcolor: 'action.hover', px: 1, py: 0.5, borderRadius: 0.5 }}>
                  {t('hardware.crossCluster.sshUnlockCommand', { tool: vmType === 'lxc' ? 'pct' : 'qm', vmid })}
                </Typography>
              </Alert>
            )}
            
            {/* Source info */}
            {/* One line when it fits: icon, name, then VMID, node and disks;
                the facts wrap under the name when the name is long. */}
            <Box
              sx={{
                display: 'flex',
                alignItems: 'center',
                flexWrap: 'wrap',
                columnGap: 2,
                rowGap: 0.5,
                px: 2.5,
                py: 2.5,
                bgcolor: 'action.hover',
                borderRadius: 1.5,
              }}
            >
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
                <Box
                  component="i"
                  className={vmType === 'lxc' ? 'ri-instance-line' : 'ri-computer-line'}
                  sx={{ fontSize: 18, flexShrink: 0, color: 'text.secondary' }}
                />
                <Typography variant="body2" fontWeight={600} noWrap>{vmName}</Typography>
                {isHaManaged && (
                  <Chip
                    icon={<i className="ri-shield-check-line" style={{ fontSize: 12 }} />}
                    label={`HA: ${haState || 'managed'}`}
                    size="small"
                    color="error"
                    sx={{ height: 20, fontSize: '0.65rem' }}
                  />
                )}
              </Box>
              <Box
                data-testid="migrate-source-facts"
                sx={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', columnGap: 0.75, color: 'text.secondary' }}
              >
                <Typography variant="caption">VMID {vmid}</Typography>
                <Typography variant="caption">·</Typography>
                <Typography variant="caption">{currentNode}</Typography>
                {vmDisks.length > 0 && (
                  <>
                    <Typography variant="caption">·</Typography>
                    <Box component="i" className="ri-hard-drive-2-line" sx={{ fontSize: 12 }} />
                    <Typography variant="caption">
                      {t('hardware.crossCluster.sourceDisks', {
                        count: vmDisks.length,
                        size: Math.round(vmDisks.reduce((acc, d) => acc + d.size, 0) * 10) / 10,
                      })}
                    </Typography>
                  </>
                )}
              </Box>
            </Box>
            
            <Box sx={{ display: 'flex', justifyContent: 'center', my: -1 }}>
              <i className="ri-arrow-down-line" style={{ fontSize: 24, opacity: 0.3 }} />
            </Box>
            
            {/* Target Cluster Selection */}
            <Box>
              <Typography variant="subtitle2" sx={{ mb: 1, display: 'flex', alignItems: 'center', gap: 1 }}>
                <i className="ri-global-line" style={{ fontSize: 16 }} />
                {t('hardware.crossCluster.targetCluster')}
              </Typography>
              
              {remoteConnectionsLoading ? (
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 2 }}>
                  <CircularProgress size={20} />
                  <Typography variant="body2" color="text.secondary">{t('hardware.crossCluster.loadingConnections')}</Typography>
                </Box>
              ) : remoteConnections.length === 0 ? (
                <Alert severity="warning">
                  {t('hardware.crossCluster.noConnectionsAvailable')}
                </Alert>
              ) : (
                <FormControl fullWidth size="small">
                  <InputLabel>{t('hardware.crossCluster.selectTargetCluster')}</InputLabel>
                  <Select
                    value={selectedRemoteConn}
                    onChange={(e) => {
                      setSelectedRemoteConn(e.target.value)
                      setSelectedRemoteNode('')
                      setSelectedRemoteStorage('')
                      setSelectedRemoteBridge('')
                    }}
                    label={t('hardware.crossCluster.selectTargetCluster')}
                  >
                    {remoteConnections.map((conn) => (
                      <MenuItem key={conn.id} value={conn.id}>
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%' }}>
                          <Box component="span" sx={{ position: 'relative', display: 'inline-flex', alignItems: 'center', width: 14, height: 14, flexShrink: 0 }}>
                            {conn.isCluster
                              ? <i className="ri-server-fill" style={{ fontSize: 14, opacity: 0.8 }} />
                              : <img src={isDark ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" width={14} height={14} style={{ opacity: 0.8 }} />
                            }
                            <Box sx={{ position: 'absolute', bottom: -2, right: -2, width: 7, height: 7, borderRadius: '50%', bgcolor: conn.status === 'offline' ? 'error.main' : 'success.main', border: '1.5px solid', borderColor: 'background.paper' }} />
                          </Box>
                          <Typography variant="body2" fontWeight={500}>{conn.name}</Typography>
                          <Typography variant="caption" sx={{ opacity: 0.6, ml: 'auto' }}>{conn.host}</Typography>
                        </Box>
                      </MenuItem>
                    ))}
                  </Select>
                </FormControl>
              )}
            </Box>
            
            {/* Target Node Selection */}
            {selectedRemoteConn && (
              <Box>
                <Typography variant="subtitle2" sx={{ mb: 1, display: 'flex', alignItems: 'center', gap: 1 }}>
                  <img src={isDark ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" width={14} height={14} style={{ opacity: 0.7 }} />
                  {t('hardware.crossCluster.targetNode')}
                </Typography>
                
                {remoteNodesLoading ? (
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 1 }}>
                    <CircularProgress size={16} />
                    <Typography variant="caption" color="text.secondary">{t('hardware.crossCluster.loadingNodes')}</Typography>
                  </Box>
                ) : remoteNodes.length === 0 ? (
                  <Alert severity="warning" sx={{ py: 0.5 }}>
                    {t('hardware.noNodeAvailable')}
                  </Alert>
                ) : (
                  <FormControl fullWidth size="small">
                    <InputLabel>{t('hardware.crossCluster.selectTargetNode')}</InputLabel>
                    <Select
                      value={selectedRemoteNode}
                      onChange={(e) => {
                        setSelectedRemoteNode(e.target.value)
                        setSelectedRemoteStorage('')
                        setSelectedRemoteBridge('')
                      }}
                      label={t('hardware.crossCluster.selectTargetNode')}
                    >
                      {remoteNodes.map((node) => {
                        const cpuPct = (node.cpu || 0) * 100
                        const memPct = node.maxmem && node.mem ? (node.mem / node.maxmem) * 100 : 0
                        return (
                        <MenuItem key={node.node} value={node.node}>
                          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%' }}>
                            <Box component="span" sx={{ position: 'relative', display: 'inline-flex', alignItems: 'center', width: 14, height: 14, flexShrink: 0 }}>
                              <img src={isDark ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" width={14} height={14} style={{ opacity: 0.8 }} />
                              <Box sx={{ position: 'absolute', bottom: -2, right: -2, width: 7, height: 7, borderRadius: '50%', bgcolor: node.status === 'online' ? 'success.main' : 'error.main', border: '1.5px solid', borderColor: 'background.paper' }} />
                            </Box>
                            <Typography variant="body2" fontWeight={500}>{node.node}</Typography>
                            <Box sx={{ ml: 'auto', display: 'flex', alignItems: 'center', gap: 1.5 }}>
                              <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                                <Typography variant="caption" sx={{ fontSize: '0.6rem', opacity: 0.6 }}>CPU</Typography>
                                <Box sx={{ width: 40, height: 4, bgcolor: 'action.hover', borderRadius: 0, overflow: 'hidden' }}>
                                  <Box sx={{ height: '100%', width: `${cpuPct}%`, background: cpuPct > 0 ? 'linear-gradient(90deg, #22c55e 0%, #eab308 50%, #ef4444 100%)' : 'transparent', backgroundSize: cpuPct > 0 ? `${(100 / cpuPct) * 100}% 100%` : '100% 100%' }} />
                                </Box>
                                <Typography variant="caption" sx={{ fontSize: '0.55rem', opacity: 0.5 }}>{cpuPct.toFixed(0)}%</Typography>
                              </Box>
                              <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                                <Typography variant="caption" sx={{ fontSize: '0.6rem', opacity: 0.6 }}>RAM</Typography>
                                <Box sx={{ width: 40, height: 4, bgcolor: 'action.hover', borderRadius: 0, overflow: 'hidden' }}>
                                  <Box sx={{ height: '100%', width: `${memPct}%`, background: memPct > 0 ? 'linear-gradient(90deg, #22c55e 0%, #eab308 50%, #ef4444 100%)' : 'transparent', backgroundSize: memPct > 0 ? `${(100 / memPct) * 100}% 100%` : '100% 100%' }} />
                                </Box>
                                <Typography variant="caption" sx={{ fontSize: '0.55rem', opacity: 0.5 }}>{Math.round(memPct)}%</Typography>
                              </Box>
                            </Box>
                          </Box>
                        </MenuItem>
                        )
                      })}
                    </Select>
                  </FormControl>
                )}
              </Box>
            )}
            
            {/* Target Storage and Bridge. Without copy the disks stay where
                they are: no storage to pick. */}
            {selectedRemoteNode && (
              <Box sx={{ display: 'grid', gridTemplateColumns: handover ? '1fr' : '1fr 1fr', gap: 2 }}>
                {!handover && (
                  <Box>
                    <Typography variant="subtitle2" sx={{ mb: 1, display: 'flex', alignItems: 'center', gap: 1 }}>
                      <i className="ri-hard-drive-2-line" style={{ fontSize: 16 }} />
                      {t('hardware.crossCluster.targetStorage')}
                    </Typography>
                  
                    {remoteStoragesLoading ? (
                      <CircularProgress size={16} />
                    ) : (
                      <FormControl fullWidth size="small">
                        <InputLabel>{t('hardware.crossCluster.storage')}</InputLabel>
                        <Select
                          value={selectedRemoteStorage}
                          onChange={(e) => setSelectedRemoteStorage(e.target.value)}
                          label={t('hardware.crossCluster.storage')}
                        >
                          {remoteStorages.map((s) => (
                            <MenuItem key={s.storage} value={s.storage}>
                              <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', width: '100%' }}>
                                <Typography variant="body2">{s.storage}</Typography>
                                <Chip label={s.type} size="small" sx={{ height: 16, fontSize: '0.6rem' }} />
                              </Box>
                            </MenuItem>
                          ))}
                        </Select>
                      </FormControl>
                    )}
                  </Box>
                )}

                <Box>
                  <Typography variant="subtitle2" sx={{ mb: 1, display: 'flex', alignItems: 'center', gap: 1 }}>
                    <i className="ri-git-branch-line" style={{ fontSize: 16 }} />
                    {t('hardware.crossCluster.targetBridge')}
                  </Typography>
                  
                  {remoteBridgesLoading ? (
                    <CircularProgress size={16} />
                  ) : (
                    <FormControl fullWidth size="small">
                      <InputLabel>{t('hardware.crossCluster.networkBridge')}</InputLabel>
                      <Select
                        value={selectedRemoteBridge}
                        onChange={(e) => setSelectedRemoteBridge(e.target.value)}
                        label={t('hardware.crossCluster.networkBridge')}
                      >
                        {remoteBridges.map((bridge) => (
                          <MenuItem key={bridge} value={bridge}>
                            {bridge}
                          </MenuItem>
                        ))}
                      </Select>
                    </FormControl>
                  )}
                </Box>
              </Box>
            )}
            
            {/* ui#1460: offered once a target storage is proven to hold the
                disks. Closed with its reason when only SSH or the proof
                is missing, absent when the guest sits on local storage. */}
            {selectedRemoteNode && sharedAnswer?.relevant && (
              <SwitchRow
                testId="migrate-handover"
                icon="ri-links-line"
                tone="primary.main"
                checked={handover}
                onChange={checked => {
                  setHandoverMode(checked)
                  if (checked && startChoice === null) setStartChoice(vmStatus === 'running')
                }}
                disabled={!handoverEligible || migrating}
                label={t('hardware.crossCluster.handover.label')}
                caption={handoverCaption}
              />
            )}

            {selectedRemoteNode && handover && (
              <SwitchRow
                testId="migrate-handover-start"
                icon="ri-play-circle-line"
                tone="success.main"
                checked={startOnTarget}
                onChange={setStartChoice}
                disabled={migrating}
                label={t('hardware.crossCluster.handover.start')}
                caption={startOnTarget ? t('hardware.crossCluster.handover.startDesc') : t('hardware.crossCluster.handover.stayStopped')}
              />
            )}

            {/* Live or offline, right under the target it applies to. */}
            {selectedRemoteNode && !handover && (
              <OnlineMigrationRow
                testId="migrate-online-cross"
                checked={onlineMigration}
                onChange={setOnlineMigration}
                disabled={!isVmRunning}
                restart={isContainer}
                label={isContainer ? t('hardware.restartMigration') : t('hardware.crossCluster.liveMigration')}
                caption={onlineCaption(t('hardware.crossCluster.liveMigrationDesc'), t('hardware.crossCluster.vmStopped'))}
              />
            )}

            {/* Checks, one compact row each. Errors first. Source-side
                prerequisites show before any target is picked. */}
            {(orderedIssues.length > 0 || prereqError || (selectedRemoteNode && selectedRemoteStorage && selectedRemoteBridge)) && (
              <Box sx={{ mt: 1 }}>
                <Box sx={{ border: 1, borderColor: 'divider', borderRadius: 1.5, overflow: 'hidden' }}>
                  {validationLoading && !validationDone ? (
                    <CheckRow severity="busy" detail={t('hardware.crossCluster.validating')} />
                  ) : (
                    <Stack divider={<Divider />}>
                      {orderedIssues.map((issue, idx) => (
                        <CheckRow
                          key={`${issue.code}-${idx}`}
                          severity={checkSeverity(issue)}
                          label={checkLabel(issue)}
                          detail={checkDetail(issue)}
                          tooltip={checkTooltip(issue)}
                          action={checkAction(issue)}
                        />
                      ))}
                      {validationDone && validationIssues.length === 0 && (
                        <CheckRow
                          severity="success"
                          label={t('hardware.crossCluster.prereq.check.allClear')}
                          detail={t('hardware.crossCluster.validationSuccess')}
                        />
                      )}
                      {prereqError && (
                        <CheckRow
                          severity="error"
                          label={t('hardware.crossCluster.prereq.check.actionFailed')}
                          detail={prereqError}
                        />
                      )}
                    </Stack>
                  )}
                </Box>

                {capturedSomething && selectedRemoteStorage && !handover && (
                  <Box sx={{ mt: 1, p: 1.5, borderRadius: 1.5, border: 1, borderColor: 'divider' }}>
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap' }}>
                      <FormControlLabel
                        sx={{ mr: 0 }}
                        control={<Switch size="small" checked={restoreEnabled} onChange={e => setRestoreEnabled(e.target.checked)} />}
                        label={<Typography variant="caption">{t('hardware.crossCluster.prereq.restoreSwitch')}</Typography>}
                      />
                      {restoreEnabled && prereqCapture?.ha && (
                        <FormControl size="small" sx={{ minWidth: 160 }}>
                          <InputLabel id="ccm-restore-ha-state-label">{t('hardware.crossCluster.prereq.restoreHaState')}</InputLabel>
                          <Select
                            labelId="ccm-restore-ha-state-label"
                            label={t('hardware.crossCluster.prereq.restoreHaState')}
                            value={restoreHaState}
                            onChange={e => setRestoreHaState(e.target.value)}
                          >
                            {['started', 'stopped', 'enabled', 'disabled', 'ignored'].map(state => (
                              <MenuItem key={state} value={state}>{state}</MenuItem>
                            ))}
                          </Select>
                        </FormControl>
                      )}
                    </Box>
                    {restoreEnabled && (prereqCapture?.replication.length ?? 0) > 0 && (
                      canRecreateReplication ? (
                        <>
                          <Box sx={{ display: 'flex', gap: 1, mt: 1.5, flexWrap: 'wrap' }}>
                            <FormControl size="small" sx={{ minWidth: 150 }}>
                              <InputLabel id="ccm-restore-replication-target-label">{t('hardware.crossCluster.prereq.restoreReplicationTarget')}</InputLabel>
                              <Select
                                labelId="ccm-restore-replication-target-label"
                                label={t('hardware.crossCluster.prereq.restoreReplicationTarget')}
                                value={restoreReplTarget}
                                onChange={e => setRestoreReplTarget(e.target.value)}
                              >
                                {remoteNodes.filter(n => n.node !== selectedRemoteNode).map(n => (
                                  <MenuItem key={n.node} value={n.node}>{n.node}</MenuItem>
                                ))}
                              </Select>
                            </FormControl>
                            <TextField
                              size="small"
                              sx={{ width: 140 }}
                              label={t('hardware.crossCluster.prereq.restoreReplicationSchedule')}
                              value={restoreReplSchedule}
                              onChange={e => setRestoreReplSchedule(e.target.value)}
                            />
                            <TextField
                              size="small"
                              sx={{ width: 130 }}
                              type="number"
                              label={t('hardware.crossCluster.prereq.restoreReplicationRate')}
                              value={restoreReplRate}
                              onChange={e => setRestoreReplRate(e.target.value === '' ? '' : Number(e.target.value))}
                              inputProps={{ min: 0 }}
                            />
                          </Box>
                          <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1 }}>
                            {t('hardware.crossCluster.prereq.restoreReplicationFullSync')}
                          </Typography>
                        </>
                      ) : (
                        <Typography variant="caption" color="warning.main" sx={{ display: 'block', mt: 1 }}>
                          {!storageSupportsReplication(selectedRemoteStorageType)
                            ? t('hardware.crossCluster.prereq.restoreReplicationUnavailableStorage', { storage: selectedRemoteStorage })
                            : t('hardware.crossCluster.prereq.restoreReplicationUnavailableNodes')}
                        </Typography>
                      )
                    )}
                    <Typography variant="caption" color="text.secondary" sx={{ display: 'block', mt: 1 }}>
                      {t('hardware.crossCluster.prereq.rollbackNote')}
                    </Typography>
                  </Box>
                )}
              </Box>
            )}
            
            {/* Advanced Options: VMID, bandwidth and source deletion mean
                nothing without copy (same VMID, no transfer, source archived). */}
            {selectedRemoteNode && !handover && (
              <>
                <Box 
                  onClick={() => setShowAdvanced(!showAdvanced)}
                  sx={{ 
                    display: 'flex', 
                    alignItems: 'center', 
                    gap: 1, 
                    cursor: 'pointer',
                    opacity: 0.8,
                    '&:hover': { opacity: 1 }
                  }}
                >
                  <i className={showAdvanced ? 'ri-arrow-down-s-line' : 'ri-arrow-right-s-line'} />
                  <Typography variant="body2" fontWeight={500}>{t('hardware.crossCluster.advancedOptions')}</Typography>
                </Box>
                
                <Collapse in={showAdvanced}>
                  <Stack spacing={2} sx={{ pl: 2, pt: 1 }}>
                    <TextField
                      label={t('hardware.crossCluster.targetVmId')}
                      type="number"
                      size="small"
                      value={targetVmid}
                      onChange={(e) => setTargetVmid(e.target.value ? Number.parseInt(e.target.value) : '')}
                      helperText={t('hardware.crossCluster.targetVmIdHelp')}
                      inputProps={{ min: 100, max: 999999999 }}
                    />
                    
                    <TextField
                      label={t('hardware.crossCluster.bandwidthLimit')}
                      type="number"
                      size="small"
                      value={bwLimit}
                      onChange={(e) => setBwLimit(e.target.value ? Number.parseInt(e.target.value) : '')}
                      helperText={t('hardware.crossCluster.bandwidthLimitHelp')}
                      InputProps={{
                        endAdornment: <InputAdornment position="end">KiB/s</InputAdornment>
                      }}
                    />
                    
                    <FormControlLabel
                      control={
                        <Checkbox
                          checked={deleteSourceAfter}
                          onChange={(e) => setDeleteSourceAfter(e.target.checked)}
                          size="small"
                        />
                      }
                      label={
                        <Box>
                          <Typography variant="body2">
                            {t('hardware.crossCluster.deleteSourceVm')}
                          </Typography>
                          <Typography variant="caption" color="text.secondary">
                            {sourceSSHEnabled === false
                              ? t('hardware.crossCluster.deleteSourceByTask')
                              : t('hardware.crossCluster.deleteSourceVmDesc')
                            }
                          </Typography>
                        </Box>
                      }
                    />
                  </Stack>
                </Collapse>
              </>
            )}
            
          </Stack>
        </TabPanel>
        <Dialog open={snapshotConfirmOpen} onClose={() => !prereqBusy && setSnapshotConfirmOpen(false)} maxWidth="xs" fullWidth aria-labelledby="ccm-snapshot-confirm-title">
          <DialogTitle id="ccm-snapshot-confirm-title">{t('hardware.crossCluster.prereq.snapshotConfirmTitle')}</DialogTitle>
          <DialogContent>
            <Typography variant="body2">{t('hardware.crossCluster.prereq.snapshotConfirmBody', { vmName })}</Typography>
            <List dense>
              {snapshotNames.map(name => <ListItem key={name}><ListItemText primary={name} /></ListItem>)}
            </List>
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setSnapshotConfirmOpen(false)} disabled={prereqBusy}>{t('hardware.cancel')}</Button>
            <Button
              variant="contained"
              color="error"
              onClick={handleDeleteSnapshots}
              disabled={prereqBusy || validationLoading}
              startIcon={prereqBusy ? <CircularProgress size={14} /> : <i className="ri-delete-bin-line" />}
            >
              {t('hardware.crossCluster.prereq.snapshotConfirmAction')}
            </Button>
          </DialogActions>
        </Dialog>
      </DialogContent>
      
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button onClick={onClose} disabled={migrating}>
          {t('hardware.cancel')}
        </Button>
        
        {activeTab === 0 ? (
          <Button 
            variant="contained" 
            onClick={handleLocalMigrate} 
            disabled={migrating || !selectedNode || nodes.length === 0 || selectedNodeBlocked || snapshotBlockers.length > 0 || storagePlanPending || storagePlanBlocked}
            startIcon={migrating ? <CircularProgress size={16} /> : <i className="ri-swap-box-line" />}
          >
            {migrating ? t('hardware.migrating') : t('hardware.migrate')}
          </Button>
        ) : (
          <Button 
            variant="contained" 
            onClick={handleCrossClusterMigrate} 
            disabled={migrating || !selectedRemoteConn || !selectedRemoteNode || (!handover && !selectedRemoteStorage) || !selectedRemoteBridge || isHaManaged || hasValidationErrors || validationLoading || prereqBusy || shutdownBusy}
            startIcon={migrating ? <CircularProgress size={16} /> : <i className={crossClusterSubmitIcon} />}
          >
            {migrating && t('hardware.crossCluster.migrating')}
            {!migrating && (handover ? t('hardware.crossCluster.handover.submit') : t('hardware.crossCluster.startMigration'))}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  )
}

export default MigrateVmDialog
