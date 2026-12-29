'use client'

import { useRBAC } from '@/contexts/RBACContext'
import React, { useState } from 'react'
import useSWR from 'swr'
import { useNicIdentityPermissions } from '@/hooks/useNicIdentityPermissions'
import dynamic from 'next/dynamic'
import { useTranslations } from 'next-intl'

import { useProxCenterTasks } from '@/contexts/ProxCenterTasksContext'

import {
  Alert,
  Box,
  Button,
  Checkbox,
  Chip,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Divider,
  FormControl,
  FormControlLabel,
  FormHelperText,
  IconButton,
  InputAdornment,
  InputLabel,
  LinearProgress,
  Link,
  MenuItem,
  Select,
  Slider,
  Snackbar,
  Stack,
  Switch,
  TablePagination,
  TextField,
  Tooltip as MuiTooltip,
  Typography,
  useTheme,
} from '@mui/material'

import { NodeRow, BulkAction } from '@/components/NodesTable'
import NumericTextField from '@/components/ui/NumericTextField'
import { NFC_CONCURRENCY_MIN, NFC_CONCURRENCY_MAX } from '@/lib/migration/nfc-progress'
import { isZeroRateLimitValid, describeZeroRateLimit } from '@/lib/migration/warm/zero-rate'
import ZeroRateSlider from '@/components/migration/ZeroRateSlider'
import CopyRateLimitFields from '@/components/migration/CopyRateLimitFields'
import { copyRatePayload, type CopyRateLimit } from '@/lib/migration/warm/copy-rate'
import { estimateIntegritySecondsPerDisk, integritySettingsFromConnection } from '@/lib/migration/integrity-settings'
import { MIGRATION_CPU_TYPES, MIGRATION_CPU_TYPE_DEFAULT, type MigrationCpuType } from '@/lib/migration/cpu-type'
import { EL10_CPU_TYPE, cpuModelLevel, cpuTooLowForEl10 } from '@/lib/migration/cpu-level'
import { diskControllerLabel } from '@/lib/proxmox/diskController'
import MigrationLogLines from './MigrationLogLines'
import MigrationReviewStep from './MigrationReviewStep'
import DiskProfileField from './DiskProfileField'
import BulkNetworkMapTable from './BulkNetworkMapTable'
import { buildNetworkMapPayload, rowTagInvalid, type BulkNetworkRow } from './bulkNetworkMap'
import type { GuestConversionReadiness } from '@/lib/migration/warm/guest-conversion-node'
import { mergeVirtV2vSupport, windowsUnsupportedByVirtV2v, type VirtV2vSupport } from '@/lib/migration/warm/virt-v2v-windows'
import { initialHardwareState, initialNicState, initialDiskState, reviewIsValid, buildHardwarePayload, buildNicsPayload, buildDisksPayload, buildDiskOptionsPayload, DEFAULT_DISK_PROFILE, type DiskProfileState, keptReviewDisks, reviewDiskStorages, tempStorageTypeFor, warmSpaceNeeds, type ReviewSource, type ReviewSourceDisk, type ReviewHardwareState, type ReviewNicState, type ReviewDiskState } from './migrationReview'
import { usedVmidsOnConnection, nextVmidOnConnection } from '@/components/hardware/utils'
import { tooltipSlotProps } from '@/components/settings/ha/tooltipSlotProps'
// Dependency-free eligibility check (NOT ./cbt, which pulls the server-only SOAP client).
import { cbtEligibility } from '@/lib/vmware/cbt-eligibility'

// Dynamic imports for HardwareModals (code-split, loaded on demand)
const AddDiskDialog = dynamic(() => import('@/components/HardwareModals').then(mod => ({ default: mod.AddDiskDialog })), { ssr: false })
const AddNetworkDialog = dynamic(() => import('@/components/HardwareModals').then(mod => ({ default: mod.AddNetworkDialog })), { ssr: false })
const EditDiskDialog = dynamic(() => import('@/components/HardwareModals').then(mod => ({ default: mod.EditDiskDialog })), { ssr: false })
const EditNetworkDialog = dynamic(() => import('@/components/HardwareModals').then(mod => ({ default: mod.EditNetworkDialog })), { ssr: false })
const EditScsiControllerDialog = dynamic(() => import('@/components/HardwareModals').then(mod => ({ default: mod.EditScsiControllerDialog })), { ssr: false })
const AddOtherHardwareDialog = dynamic(() => import('@/components/HardwareModals').then(mod => ({ default: mod.AddOtherHardwareDialog })), { ssr: false })
const EditOtherHardwareDialog = dynamic(() => import('@/components/HardwareModals').then(mod => ({ default: mod.EditOtherHardwareDialog })), { ssr: false })
const CloneVmDialog = dynamic(() => import('@/components/HardwareModals').then(mod => ({ default: mod.CloneVmDialog })), { ssr: false })
import { MigrateVmDialog, CrossClusterMigrateParams } from '@/components/MigrateVmDialog'

import { effectiveMigrationLimits } from '@/lib/migration/migration-limits'
import { BULK_MIG_CONCURRENCY_MIN, bulkTargetNodes, bulkTempBytesRequired, bulkVmDiskBytes, clampBulkConcurrency } from '../bulkMigrationConfig'
import { countExtVmPower, isSourcePaused, isSourcePoweredOn } from '../extVmList'
import { bulkBatchFromPayload, bulkJobRowTone, bulkJobsAwaitingCutover, bulkJobsWithSyncInterval, bulkRowsFromBatch, countBulkJobs, fetchBulkBatch, isTerminalJobStatus, orderBulkJobs, type BulkMigBatch, type BulkMigJobRow } from '../bulkJobList'
import { bulkBatchSourceLogo, sourceHypervisorName } from '@/lib/migration/bulkBatchOpen'
import { pageOf } from '@/lib/paging'
import { STICKY_PAGER_SX } from '@/components/ui/PagedRows'
import { isNodeActionDrainOver, nodeActionDrainConfig, nodeActionDrainProgress, nodeActionDrainReason, nodeActionDrainRemaining, type NodeActionDrain } from '@/lib/tasks/nodeActionDrain'
import FailureReasonText from '@/components/tasks/FailureReasonText'
import TaskLogButton from '@/components/tasks/TaskLogButton'
import PendingChangesWarning from '@/components/migration/PendingChangesWarning'
import HostDrainDialog from '@/components/HostDrainDialog'
import CephNooutOption from '@/components/ceph/CephNooutOption'
import { useCephNoout } from '@/hooks/useCephNoout'
import CreateVmDialog from '../CreateVmDialog'
import CreateLxcDialog from '../CreateLxcDialog'
import HaGroupDialog from '../HaGroupDialog'
import HaRuleDialog from '../HaRuleDialog'
import { isAtLeast, parsePveVersion } from '@/lib/connections/check/versionGates'

import type { InventorySelection } from '../types'
import { parseNodeId, parseVmId, HOTPLUG_DEVICES, LXC_FEATURES, canEditLxcFeature, parseLxcFeatures, toggleLxcFeature } from '../helpers'
import { AllVmItem, HostItem } from '../InventoryTree'
import { PlayArrowIcon, StopIcon, PowerSettingsNewIcon } from './IconWrappers'
import { StatusIcon } from './TreeIcons'
import { coldConversionApplies, coldSkipsConversion, v2vDepsMissing } from './coldConversion'
import { warmCutoverPayload, vsanBlocksMigrationType, vsanBlocksDirectEsxiRun, requiredTempBytes, warmNeedsBlockStorage, isDowntimeBudgetValid, DOWNTIME_BUDGET_PRESETS, DOWNTIME_BUDGET_DEFAULT_SEC, DOWNTIME_BUDGET_MIN_SEC, DOWNTIME_BUDGET_MAX_SEC, downtimeBudgetIndex, formatDowntimeBudget } from './migrationGuards'
import { SYNC_INTERVAL_STEPS_SEC, formatSyncInterval, syncIntervalStepIndex } from '@/lib/migration/warm/sync-interval'
import WarmCutoverButton from './WarmCutoverButton'
import BulkCutoverDialog from './BulkCutoverDialog'
import SyncIntervalButton from './SyncIntervalButton'
import CopyRateButton from './CopyRateButton'
import MigrationTestButton from './MigrationTestButton'
import CancelMigrationDialog from './CancelMigrationDialog'
import MigrationTestBanner from './MigrationTestBanner'
import SyncIntervalDialog from './SyncIntervalDialog'
import SyncIntervalSlider from './SyncIntervalSlider'
import ForcePowerOffButton from './ForcePowerOffButton'
import RootChoiceButton from './RootChoiceButton'
import { statusChipLabelKey, isWaitDisplayKey } from './migrationWaitDisplay'
import { useToast } from '@/contexts/ToastContext'
import { copyToClipboard } from '@/lib/clipboard'
import { migrationLogText } from '../migrationLogText'
import { bulkLoadProjection } from '../bulkLoadProjection'
import MigrationLiveColumns, { type LiveJob } from './MigrationLiveColumns'
import LiveLogBox from '@/components/ui/LiveLogBox'
import BulkLoadProjectionBlock from './BulkLoadProjectionBlock'
import BulkWarmReadinessAlert, { RecheckButton, conversionSpaceValues, installGuestConversion, useBulkWarmReadiness, useWarmSetupConfirmText } from './BulkWarmReadiness'
import NodeDownloadsHint from './NodeDownloadsHint'
import { COLD_NODE_DOWNLOADS, WARM_NODE_DOWNLOADS } from '@/lib/migration/node-download-catalog'
import { scriptReasons } from '@/lib/migration/node-downloads'
import { VIRT_V2V_BACKPORT_DEB } from '@/lib/migration/virt-v2v-backport'
import { GuestSpaceBatchAlert } from './GuestSpaceAlert'
import { CheckLine, MigrationChecksPanel, coldSourceRow, guestSpaceRow, toolsReadyRow } from './MigrationChecks'
import { reportedSystemDrive, type GuestDiskUsage } from '@/lib/migration/guest-space-report'
import { ColdBatchReachAlert, coldSourceBlocksLaunch, coldBatchBlocksLaunch, bulkColdState, hostedCloudShape, type ColdSourceReach, type ColdSourceReachState, type ColdBatchReach } from './ColdSourceReachability'
import { OPENVDDK_DEFAULT_LIBDIR, OPENVDDK_KIT } from '@/lib/migration/warm/vddk-library'

/**
 * Which sources may be migrated warm. VMware (direct ESXi) and vCenter read
 * through the VDDK; an XCP-ng pool qualifies only in the XAPI (direct pool)
 * mode, the one that exposes changed block tracking and an NBD export. The XO
 * mode has neither, and the migration route refuses warm there (it also treats
 * a missing subType as XO), so the selector must not offer it.
 */
export /** Source power state as reported by the inventory routes (VMware: poweredOn, XCP-ng and others: running). */
// Bulk dialog lists (selected VMs, job rows) page by this many rows (roadmap#53).
const BULK_LIST_PER_PAGE = 10
// Power-state warnings name this many VMs, then count the rest.
const BULK_WARN_NAMES = 5
// Past this many VMs, the log filter is a list instead of one chip per VM.
const BULK_LOG_CHIPS_MAX = 5

/** Migration type of a bulk job: Hyper-V and Nutanix are cold only, sshfs_boot is ESXi-direct only. */
function bulkJobMigrationType(migType: string, s: { coldOnly: boolean; vcenter: boolean }): string {
  if (s.coldOnly) return 'cold'
  if (s.vcenter && migType === 'sshfs_boot') return 'cold'
  return migType
}

const warmAllowedFor = (info?: { hostType?: string; connSubType?: string | null } | null) =>
  info?.hostType === 'vmware' ||
  info?.hostType === 'vcenter' ||
  (info?.hostType === 'xcpng' && info?.connSubType === 'xapi')

/* ------------------------------------------------------------------ */
/* Props                                                               */
/* ------------------------------------------------------------------ */

export interface InventoryDialogsProps {
  // Core data
  selection: InventorySelection | null
  data: any
  allVms: AllVmItem[]
  hosts: HostItem[]

  // Node action dialog
  nodeActionDialog: { action: 'reboot' | 'shutdown'; nodeName: string; connId?: string; node?: string } | null
  setNodeActionDialog: (v: { action: 'reboot' | 'shutdown'; nodeName: string; connId?: string; node?: string } | null) => void
  nodeActionBusy: boolean
  setNodeActionBusy: (v: boolean) => void
  nodeActionStep: string | null
  setNodeActionStep: (v: string | null) => void
  nodeActionMigrateTarget: string
  setNodeActionMigrateTarget: (v: string) => void
  nodeActionFailedVms: NodeActionFailedVm[]
  setNodeActionFailedVms: (v: NodeActionFailedVm[]) => void
  nodeActionShutdownFailed: boolean
  setNodeActionShutdownFailed: (v: boolean) => void
  nodeActionLocalVms: Set<string>
  nodeActionStorageLoading: boolean
  nodeActionShutdownLocal: boolean
  setNodeActionShutdownLocal: (v: boolean) => void

  // Create VM/LXC dialogs
  createVmDialogOpen: boolean
  setCreateVmDialogOpen: (v: boolean) => void
  createLxcDialogOpen: boolean
  setCreateLxcDialogOpen: (v: boolean) => void
  effectiveCreateDefaults: { connId?: string; node?: string }
  handleVmCreated: (vmid: string, connId: string, node: string) => void
  handleLxcCreated: (ctid: string, connId: string, node: string) => void

  // Hardware dialogs
  addDiskDialogOpen: boolean
  setAddDiskDialogOpen: (v: boolean) => void
  addNetworkDialogOpen: boolean
  setAddNetworkDialogOpen: (v: boolean) => void
  editScsiControllerDialogOpen: boolean
  setEditScsiControllerDialogOpen: (v: boolean) => void
  editDiskDialogOpen: boolean
  setEditDiskDialogOpen: (v: boolean) => void
  editNetworkDialogOpen: boolean
  setEditNetworkDialogOpen: (v: boolean) => void
  addOtherHardwareDialogOpen: boolean
  setAddOtherHardwareDialogOpen: (v: boolean) => void
  editOtherHardwareDialogOpen: boolean
  setEditOtherHardwareDialogOpen: (v: boolean) => void
  selectedOtherHardware: any
  setSelectedOtherHardware: (v: any) => void
  selectedDisk: any
  setSelectedDisk: (v: any) => void
  editDiskInitialTab: number
  setEditDiskInitialTab: (v: number) => void
  selectedNetwork: any
  setSelectedNetwork: (v: any) => void
  handleSaveDisk: (...args: any[]) => any
  handleSaveNetwork: (...args: any[]) => any
  handleSaveScsiController: (...args: any[]) => any
  handleEditDisk: (...args: any[]) => any
  handleDetachDisk: (...args: any[]) => any
  handleResizeDisk: (...args: any[]) => any
  handleMoveDisk: (...args: any[]) => any
  handleDeleteNetwork: (...args: any[]) => any

  // Migrate / Clone dialogs (from VM detail)
  migrateDialogOpen: boolean
  setMigrateDialogOpen: (v: boolean) => void
  cloneDialogOpen: boolean
  setCloneDialogOpen: (v: boolean) => void
  handleMigrateVm: (...args: any[]) => any
  handleCrossClusterMigrate: (params: CrossClusterMigrateParams) => any
  handleCloneVm: (...args: any[]) => any
  selectedVmIsCluster: boolean

  // Migrate / Clone dialogs (from table)
  tableMigrateVm: any
  setTableMigrateVm: (v: any) => void
  tableCloneVm: any
  setTableCloneVm: (v: any) => void
  handleTableMigrateVm: (...args: any[]) => any
  handleTableCrossClusterMigrate: (params: CrossClusterMigrateParams) => any
  handleTableCloneVm: (...args: any[]) => any

  // Edit option dialog
  editOptionDialog: { key: string; label: string; value: any; type: 'text' | 'boolean' | 'select' | 'vga' | 'hotplug' | 'features'; options?: { value: string; label: string }[]; unprivileged?: boolean } | null
  setEditOptionDialog: (v: any) => void
  /** Save failure of the option dialog, shown inline instead of a native alert (#566). */
  editOptionError?: string | null
  editOptionValue: any
  setEditOptionValue: (v: any) => void
  editOptionSaving: boolean
  handleSaveOption: () => Promise<void>

  // HA dialogs
  haGroupDialogOpen: boolean
  setHaGroupDialogOpen: (v: boolean) => void
  editingHaGroup: any
  setEditingHaGroup: (v: any) => void
  deleteHaGroupDialog: any
  setDeleteHaGroupDialog: (v: any) => void
  haRuleDialogOpen: boolean
  setHaRuleDialogOpen: (v: boolean) => void
  editingHaRule: any
  setEditingHaRule: (v: any) => void
  deleteHaRuleDialog: any
  setDeleteHaRuleDialog: (v: any) => void
  haRuleType: 'node-affinity' | 'resource-affinity'
  clusterHaResources: any[]
  clusterPveMajorVersion: number
  /** Exact PVE version of the cluster (`9.3.1`), '' while unknown. */
  clusterPveVersion?: string
  loadClusterHa: (connId: string) => void

  // Confirm action dialog
  confirmAction: { action: string; title: string; message: string; vmName?: string; onConfirm: () => Promise<void> } | null
  setConfirmAction: (v: any) => void
  confirmActionLoading: boolean

  // Backup dialog
  createBackupDialogOpen: boolean
  setCreateBackupDialogOpen: (v: boolean) => void
  backupStorage: string
  setBackupStorage: (v: string) => void
  backupMode: 'snapshot' | 'suspend' | 'stop'
  setBackupMode: (v: 'snapshot' | 'suspend' | 'stop') => void
  backupCompress: 'zstd' | 'lzo' | 'gzip' | 'none'
  setBackupCompress: (v: 'zstd' | 'lzo' | 'gzip' | 'none') => void
  backupNote: string
  setBackupNote: (v: string) => void
  creatingBackup: boolean
  setCreatingBackup: (v: boolean) => void
  backupStorages: any[]
  loadBackups: (
    vmid: string,
    vmType: string,
    connId?: string,
    opts?: { node?: string; scanVzdump?: boolean },
  ) => void

  // Delete VM dialog
  deleteVmDialogOpen: boolean
  setDeleteVmDialogOpen: (v: boolean) => void
  deleteVmConfirmText: string
  setDeleteVmConfirmText: (v: string) => void
  deletingVm: boolean
  deleteVmPurge: boolean
  setDeleteVmPurge: (v: boolean) => void
  handleDeleteVm: () => Promise<void>

  // Convert to template dialog
  convertTemplateDialogOpen: boolean
  setConvertTemplateDialogOpen: (v: boolean) => void
  convertingTemplate: boolean
  handleConvertTemplate: () => Promise<void>

  // Unlock error dialog
  unlockErrorDialog: { open: boolean; error: string; hint?: string; lockType?: string }
  setUnlockErrorDialog: (v: { open: boolean; error: string; hint?: string; lockType?: string }) => void

  // Bulk action dialog
  bulkActionDialog: { open: boolean; action: BulkAction | null; node: NodeRow | null; targetNode: string }
  setBulkActionDialog: (v: any) => void
  executeBulkAction: () => void

  // ESXi / External migration dialog
  esxiMigrateVm: { vmid: string; name: string; connId: string; connName: string; cpu?: number; memoryMB?: number; committed?: number; guestOS?: string; licenseFull?: boolean; hostType?: string; connSubType?: string | null; diskPaths?: string[]; diskMountPaths?: string[]; status?: string; toolsStatus?: string; toolsRunningStatus?: string } | null
  setEsxiMigrateVm: (v: any) => void
  migTargetConn: string
  setMigTargetConn: (v: string) => void
  migTargetNode: string
  setMigTargetNode: (v: string) => void
  migTargetStorage: string
  setMigTargetStorage: (v: string) => void
  migTargetVmid: string
  setMigTargetVmid: (v: string) => void
  migTargetVmidStatus: 'idle' | 'checking' | 'available' | 'taken' | 'invalid'
  setMigTargetVmidStatus: (v: 'idle' | 'checking' | 'available' | 'taken' | 'invalid') => void
  migNetworkBridge: string
  setMigNetworkBridge: (v: string) => void
  migVlanTag: string
  setMigVlanTag: (v: string) => void
  migBridges: any[]
  migStartAfter: boolean
  setMigStartAfter: (v: boolean) => void
  migConvertToQcow2: boolean
  migManualCutover: boolean
  setMigManualCutover: (v: boolean) => void
  /** Seconds between two syncs of a manual warm hold; null follows the source connection. Optional so older callers keep the default. */
  migSyncIntervalSec?: number | null
  setMigSyncIntervalSec?: (v: number | null) => void
  migConvertGuest: boolean
  setMigConvertGuest: (v: boolean) => void
  migEfiPreEnrolledKeys: boolean
  setMigEfiPreEnrolledKeys: (v: boolean) => void
  migDowntimeBudget: string
  setMigDowntimeBudget: (v: string) => void
  migZeroRateLimit: string
  setMigZeroRateLimit: (v: string) => void
  migCopyRateLimit: CopyRateLimit | null
  setMigCopyRateLimit: (v: CopyRateLimit | null) => void
  migBulkConcurrency: number
  setMigBulkConcurrency: (v: number) => void
  migCopyVmk: string
  setMigCopyVmk: (v: string) => void
  setMigConvertToQcow2: (v: boolean) => void
  migCpuType: string
  setMigCpuType: (v: string) => void
  // Two-step VMware dialog (#317): the review step and its editable state.
  migStep: 'config' | 'review'
  setMigStep: (v: 'config' | 'review') => void
  migHardware: ReviewHardwareState
  setMigHardware: (v: ReviewHardwareState) => void
  migNics: ReviewNicState[]
  setMigNics: (v: ReviewNicState[]) => void
  migDiskPaths: string
  setMigDiskPaths: (v: string) => void
  migTempStorage: string
  setMigTempStorage: (v: string) => void
  migV2vRoot: string
  setMigV2vRoot: (v: string) => void
  migNfcConcurrency: number
  setMigNfcConcurrency: (v: number) => void
  migType: 'cold' | 'sshfs_boot' | 'warm'
  setMigType: (v: 'cold' | 'sshfs_boot' | 'warm') => void
  migTransferMode: 'https' | 'sshfs' | 'auto'
  setMigTransferMode: (v: 'https' | 'sshfs' | 'auto') => void
  migPveConnections: any[]
  migNodes: any[]
  migStorages: any[]
  // Optional so the existing prop factories keep type-checking without them:
  // absent means "no load in flight, no failure", which is the pre-#742 shape.
  migStoragesLoading: boolean
  migStoragesError: string | null
  retryMigStorages: () => void
  migSshfsAvailable: boolean | null
  vcenterPreflight: { checked: boolean; ok: boolean; installing: boolean; errors: string[]; virtV2vInstalled: boolean; virtioWinInstalled: boolean; nbdkitInstalled: boolean; nbdcopyInstalled: boolean; guestfsToolsInstalled: boolean; ovmfInstalled: boolean; ntfsCompressionPluginInstalled: boolean; detectedDisks: string[]; tempStorages: { path: string; availableBytes: number; totalBytes: number; filesystem: string }[]; installError?: { hintKey?: '401_enterprise'; output: string }; virtV2v?: VirtV2vSupport } | null
  setVcenterPreflight: React.Dispatch<React.SetStateAction<InventoryDialogsProps['vcenterPreflight']>>
  migStarting: boolean
  setMigStarting: (v: boolean) => void
  migJobId: string | null
  setMigJobId: (v: string | null) => void
  migJob: any
  setMigJob: (v: any) => void
  migNodeOptions: any[]

  // Bulk migration
  bulkMigSelected: Set<string>
  setBulkMigSelected: (v: Set<string>) => void
  bulkMigOpen: boolean
  setBulkMigOpen: (v: boolean) => void
  bulkMigStarting: boolean
  setBulkMigStarting: (v: boolean) => void
  bulkMigJobs: BulkMigJobRow[]
  setBulkMigJobs: (v: BulkMigJobRow[]) => void
  bulkMigProgressExpanded: boolean
  setBulkMigProgressExpanded: (v: React.SetStateAction<boolean>) => void
  bulkMigLogsExpanded: boolean
  setBulkMigLogsExpanded: (v: React.SetStateAction<boolean>) => void
  bulkMigLogsFilter: string | null
  setBulkMigLogsFilter: (v: string | null) => void
  // The server-side batch the dialog follows (roadmap#53), polled by InventoryDetails.
  bulkMigBatch: BulkMigBatch | null
  setBulkMigBatch: (v: BulkMigBatch | null) => void
  bulkMigHostInfo: any

  // Upgrade dialog
  upgradeDialogOpen: boolean
  setUpgradeDialogOpen: (v: boolean) => void
}

/* ------------------------------------------------------------------ */
/* Component                                                           */
/* ------------------------------------------------------------------ */

/*
 * The bulk concurrency cap is the "Maximum parallel migrations" setting of the
 * bulk dialog (roadmap#53), clamped by ../bulkMigrationConfig.ts and sent with
 * the batch: the server stores it on the batch row and starts the queued jobs
 * that many at a time. Previously each file declared its own constant and they
 * silently drifted (dialogs at 1, details at 2).
 */

/**
 * A <pre>-style code block with an overlaid "Copy" button. The command is
 * copied to the user's clipboard via the Clipboard API on click, and the icon
 * swaps to a checkmark for ~1.5s to give visual confirmation. Used by the
 * virtio-win manual install instructions so the user can paste straight into
 * their Proxmox SSH session without hand-selecting the text.
 *
 * Extracted as its own component because it carries a tiny local state (the
 * "copied" flag) which can't live inside the IIFEs that render the preflight
 * checklists around it.
 */
function CopyableCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false)
  const handleCopy = async () => {
    // copyToClipboard tries the modern Clipboard API first and falls back to
    // an execCommand('copy') textarea for HTTP/LAN-IP deployments where that
    // API is unavailable (self-hosted ProxCenter is not always behind HTTPS).
    const ok = await copyToClipboard(command)
    if (ok) {
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    }
  }
  return (
    <Box sx={{ position: 'relative' }}>
      <Box
        component="pre"
        sx={{
          bgcolor: (theme) => theme.palette.mode === 'dark' ? 'rgba(0,0,0,0.3)' : 'rgba(0,0,0,0.04)',
          p: 1, pr: 5, borderRadius: 1, fontSize: 10, m: 0, overflow: 'auto',
          fontFamily: 'monospace', whiteSpace: 'pre-wrap', wordBreak: 'break-all',
        }}
      >
        {command}
      </Box>
      <IconButton
        size="small"
        onClick={handleCopy}
        title={copied ? 'Copied!' : 'Copy to clipboard'}
        sx={{
          position: 'absolute', top: 4, right: 4,
          bgcolor: (theme) => theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.06)',
          '&:hover': { bgcolor: (theme) => theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.15)' : 'rgba(0,0,0,0.12)' },
        }}
      >
        <i className={copied ? 'ri-check-line' : 'ri-file-copy-line'} style={{ fontSize: 14, color: copied ? '#2e7d32' : undefined }} />
      </IconButton>
    </Box>
  )
}

/**
 * Copy button of a migration log panel (roadmap#53): copies the lines the
 * panel shows, as text (see migrationLogText), and swaps to a green check for
 * 2 s. Same look as the button of CopyableCommand. The click never reaches the
 * collapsible title row it sits in.
 */
function CopyLogsButton({ getText, sx }: { getText: () => string; sx?: object }) {
  const t = useTranslations()
  const [copied, setCopied] = useState(false)
  const handleCopy = async (e: React.MouseEvent) => {
    e.stopPropagation()
    if (await copyToClipboard(getText())) {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }
  }
  return (
    <MuiTooltip title={copied ? t('inventoryPage.esxiMigration.logsCopied') : t('inventoryPage.esxiMigration.copyLogs')}>
      <IconButton
        size="small"
        onClick={handleCopy}
        aria-label={t('inventoryPage.esxiMigration.copyLogs')}
        data-testid="copy-migration-logs"
        sx={{
          bgcolor: (theme) => theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.06)',
          '&:hover': { bgcolor: (theme) => theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.15)' : 'rgba(0,0,0,0.12)' },
          ...sx,
        }}
      >
        <i className={copied ? 'ri-check-line' : 'ri-file-copy-line'} style={{ fontSize: 14, color: copied ? '#2e7d32' : undefined }} />
      </IconButton>
    </MuiTooltip>
  )
}

// Guests listed by the node reboot/shutdown dialog, drawn like the inventory
// tree: type icon with its status dot, name, then the vmid.
type NodeActionGuest = { connId: string; vmid: string; name: string; type: string; status?: string; error?: string; upid?: string | null; taskNode?: string }

/** A guest the evacuation could not move, with why and its task when PVE ran one (#926). */
export type NodeActionFailedVm = { vmid: string; name: string; connId: string; type: string; node: string; error: string; upid?: string | null; taskNode?: string }

function NodeActionGuestList({ vms, limit = 8 }: { vms: NodeActionGuest[]; limit?: number }) {
  return (
    <Box sx={{ mt: 1, display: 'flex', flexDirection: 'column', gap: 0.5 }}>
      {vms.slice(0, limit).map(vm => (
        <Box key={`${vm.connId}:${vm.vmid}`} sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
          <StatusIcon status={vm.status} type="vm" vmType={vm.type} />
          <Typography variant="body2" sx={{ flexShrink: 0 }}>{vm.name}</Typography>
          <Typography variant="caption" sx={{ opacity: 0.5, flexShrink: 0 }}>{vm.vmid}</Typography>
          <FailureReasonText reason={vm.error} sx={{ ml: 0.5 }} />
          {vm.upid && <TaskLogButton connectionId={vm.connId} upid={vm.upid} node={vm.taskNode} size={14} />}
        </Box>
      ))}
      {vms.length > limit && <Typography variant="caption" sx={{ opacity: 0.7 }}>+{vms.length - limit}</Typography>}
    </Box>
  )
}

/**
 * The migration type the API gets: Hyper-V and Nutanix are cold only, and a
 * vCenter source has no SSHFS boot mode (virt-v2v), so that choice runs cold.
 */
export function requestedMigrationType(hostType: string | undefined, migType: string): string {
  if (hostType === 'hyperv' || hostType === 'nutanix') return 'cold'
  if (hostType === 'vcenter' && migType === 'sshfs_boot') return 'cold'
  return migType
}

export default function InventoryDialogs(props: InventoryDialogsProps) {
  const { hasPermission } = useRBAC()
  const canEditHardware = hasPermission('vm.config.hardware')
  const canChangeMedia = hasPermission('vm.config.media')
  const canSnapshot = hasPermission('vm.snapshot')
  const {
    selection, data, allVms, hosts,
    nodeActionDialog, setNodeActionDialog, nodeActionBusy, setNodeActionBusy, nodeActionStep, setNodeActionStep,
    nodeActionMigrateTarget, setNodeActionMigrateTarget, nodeActionFailedVms, setNodeActionFailedVms,
    nodeActionShutdownFailed, setNodeActionShutdownFailed, nodeActionLocalVms, nodeActionStorageLoading,
    nodeActionShutdownLocal, setNodeActionShutdownLocal,
    createVmDialogOpen, setCreateVmDialogOpen, createLxcDialogOpen, setCreateLxcDialogOpen,
    effectiveCreateDefaults, handleVmCreated, handleLxcCreated,
    addDiskDialogOpen, setAddDiskDialogOpen, addNetworkDialogOpen, setAddNetworkDialogOpen,
    editScsiControllerDialogOpen, setEditScsiControllerDialogOpen, editDiskDialogOpen, setEditDiskDialogOpen,
    editNetworkDialogOpen, setEditNetworkDialogOpen, addOtherHardwareDialogOpen, setAddOtherHardwareDialogOpen,
    editOtherHardwareDialogOpen, setEditOtherHardwareDialogOpen, selectedOtherHardware, setSelectedOtherHardware,
    selectedDisk, setSelectedDisk, editDiskInitialTab, setEditDiskInitialTab, selectedNetwork, setSelectedNetwork,
    handleSaveDisk, handleSaveNetwork, handleSaveScsiController, handleEditDisk, handleDetachDisk,
    handleResizeDisk, handleMoveDisk, handleDeleteNetwork,
    migrateDialogOpen, setMigrateDialogOpen, cloneDialogOpen, setCloneDialogOpen,
    handleMigrateVm, handleCrossClusterMigrate, handleCloneVm, selectedVmIsCluster,
    tableMigrateVm, setTableMigrateVm, tableCloneVm, setTableCloneVm,
    handleTableMigrateVm, handleTableCrossClusterMigrate, handleTableCloneVm,
    editOptionDialog, setEditOptionDialog, editOptionValue, setEditOptionValue, editOptionSaving, handleSaveOption, editOptionError,
    haGroupDialogOpen, setHaGroupDialogOpen, editingHaGroup, setEditingHaGroup,
    deleteHaGroupDialog, setDeleteHaGroupDialog, haRuleDialogOpen, setHaRuleDialogOpen,
    editingHaRule, setEditingHaRule, deleteHaRuleDialog, setDeleteHaRuleDialog,
    haRuleType, clusterHaResources, clusterPveMajorVersion, clusterPveVersion, loadClusterHa,
    confirmAction, setConfirmAction, confirmActionLoading,
    createBackupDialogOpen, setCreateBackupDialogOpen, backupStorage, setBackupStorage,
    backupMode, setBackupMode, backupCompress, setBackupCompress, backupNote, setBackupNote,
    creatingBackup, setCreatingBackup, backupStorages, loadBackups,
    deleteVmDialogOpen, setDeleteVmDialogOpen, deleteVmConfirmText, setDeleteVmConfirmText,
    deletingVm, deleteVmPurge, setDeleteVmPurge, handleDeleteVm,
    convertTemplateDialogOpen, setConvertTemplateDialogOpen, convertingTemplate, handleConvertTemplate,
    unlockErrorDialog, setUnlockErrorDialog,
    bulkActionDialog, setBulkActionDialog, executeBulkAction,
    esxiMigrateVm, setEsxiMigrateVm, migTargetConn, setMigTargetConn, migTargetNode, setMigTargetNode,
    migTargetStorage, setMigTargetStorage,
    migTargetVmid, setMigTargetVmid, migTargetVmidStatus, setMigTargetVmidStatus,
    migNetworkBridge, setMigNetworkBridge, migVlanTag, setMigVlanTag, migBridges,
    migStartAfter, setMigStartAfter, migConvertToQcow2, setMigConvertToQcow2,
    migCpuType, setMigCpuType,
    migStep, setMigStep, migHardware, setMigHardware, migNics, setMigNics,
    migManualCutover, setMigManualCutover,
    migSyncIntervalSec, setMigSyncIntervalSec,
    migConvertGuest, setMigConvertGuest, migEfiPreEnrolledKeys, setMigEfiPreEnrolledKeys,
    migDowntimeBudget, setMigDowntimeBudget,
    migZeroRateLimit, setMigZeroRateLimit,
    migCopyRateLimit, setMigCopyRateLimit,
    migBulkConcurrency, setMigBulkConcurrency,
    migCopyVmk, setMigCopyVmk,
    migDiskPaths, setMigDiskPaths, migTempStorage, setMigTempStorage, migV2vRoot, setMigV2vRoot,
    migNfcConcurrency, setMigNfcConcurrency,
    migType, setMigType, migTransferMode, setMigTransferMode, migPveConnections, migNodes, migStorages,
    migStoragesLoading, migStoragesError, retryMigStorages,
    migSshfsAvailable, vcenterPreflight, setVcenterPreflight, migStarting, setMigStarting,
    migJobId, setMigJobId, migJob, setMigJob, migNodeOptions,
    bulkMigSelected, setBulkMigSelected, bulkMigOpen, setBulkMigOpen, bulkMigStarting, setBulkMigStarting,
    bulkMigJobs, setBulkMigJobs, bulkMigProgressExpanded, setBulkMigProgressExpanded,
    bulkMigLogsExpanded, setBulkMigLogsExpanded, bulkMigLogsFilter, setBulkMigLogsFilter,
    bulkMigBatch, setBulkMigBatch, bulkMigHostInfo,
    upgradeDialogOpen, setUpgradeDialogOpen,
  } = props

  const t = useTranslations()
  const { canEditVlan } = useNicIdentityPermissions()
  // Proxmox VE 9.3: node-affinity rules can keep their resources off their nodes.
  const clusterVersion = parsePveVersion(clusterPveVersion)
  const nodeAffinityDirection = !!clusterVersion && isAtLeast(clusterVersion, [9, 3])
  const theme = useTheme()
  const toast = useToast()
  const { addTask: addPCTask, registerOnRestore } = useProxCenterTasks()
  // Node reboot/shutdown: the evacuation is a host drain (#248). Placement is
  // automatic unless the operator names one target; the last drain is kept
  // so a partial one can be forced past explicitly.
  const [nodeActionPlacement, setNodeActionPlacement] = useState<'auto' | 'manual'>('auto')
  const [nodeActionDrain, setNodeActionDrain] = useState<NodeActionDrain | null>(null)
  // The node of the reboot/shutdown dialog, and its per-host Ceph noout
  // (ui#1164), read when the dialog opens and set before the drain.
  const nodeActionConnId = nodeActionDialog?.connId || (selection?.type === 'node' ? parseNodeId(selection.id).connId : '')
  const nodeActionNode = nodeActionDialog?.node || (selection?.type === 'node' ? parseNodeId(selection.id).node : '')
  const nodeActionNoout = useCephNoout({ connId: nodeActionConnId, node: nodeActionNode, open: nodeActionDialog !== null, mode: 'enter' })

  // virtio-win ISO download progress (background curl + polling)
  const [virtioWinProgress, setVirtioWinProgress] = useState<{ downloading: boolean; percent: number; sizeBytes: number } | null>(null)
  const virtioWinPollRef = React.useRef<ReturnType<typeof setInterval> | null>(null)

  // Cleanup polling on unmount
  React.useEffect(() => {
    return () => { if (virtioWinPollRef.current) clearInterval(virtioWinPollRef.current) }
  }, [])

  // Debounced availability check for the user-picked target VMID. Hits
  // /cluster/nextid?vmid=<n> on the target PVE; PVE 200s when the id is
  // free and 400s when taken. We surface that as inline status next to
  // the input so the user knows before clicking Migrate.
  React.useEffect(() => {
    if (!migTargetVmid) {
      setMigTargetVmidStatus('idle')
      return
    }
    const trimmed = migTargetVmid.trim()
    const n = Number(trimmed)
    if (!/^\d+$/.test(trimmed) || !Number.isInteger(n) || n < 100 || n > 999999999) {
      setMigTargetVmidStatus('invalid')
      return
    }
    if (!migTargetConn) {
      // Connection not picked yet — can't check, leave idle.
      setMigTargetVmidStatus('idle')
      return
    }
    setMigTargetVmidStatus('checking')
    const controller = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(
          `/api/v1/connections/${encodeURIComponent(migTargetConn)}/cluster/nextid?vmid=${encodeURIComponent(trimmed)}`,
          { signal: controller.signal }
        )
        if (!res.ok) {
          setMigTargetVmidStatus('invalid')
          return
        }
        const json = await res.json()
        setMigTargetVmidStatus(json?.available ? 'available' : 'taken')
      } catch (err: any) {
        if (err?.name === 'AbortError') return
        setMigTargetVmidStatus('invalid')
      }
    }, 400)
    return () => {
      clearTimeout(timer)
      controller.abort()
    }
  }, [migTargetVmid, migTargetConn, setMigTargetVmidStatus])

  // Shared error Alert rendered above the missing-tools list when the apt
  // install just failed. Identical between the single-VM v2v dialog and the
  // bulk migration dialog, so kept as one render closure.
  const installErrorAlert = vcenterPreflight?.installError ? (
    <Alert
      severity="error"
      sx={{ fontSize: 12, mb: 1, '& .MuiAlert-message': { width: '100%' } }}
      icon={<i className="ri-error-warning-line" style={{ fontSize: 18 }} />}
    >
      <Typography variant="body2" sx={{ fontWeight: 600, mb: 0.5 }}>
        {t('inventoryPage.esxiMigration.installFailedTitle')}
      </Typography>
      {vcenterPreflight.installError.hintKey === '401_enterprise' && (
        <>
          <Typography variant="body2" sx={{ mb: 1 }}>
            {t('inventoryPage.esxiMigration.installFailed401EnterpriseHint')}
          </Typography>
          <Box
            component="pre"
            sx={{
              m: 0, mb: 1, p: 1,
              bgcolor: 'background.default',
              borderRadius: 1,
              fontSize: 11,
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-all',
            }}
          >{`for f in /etc/apt/sources.list.d/*.sources; do grep -q "enterprise.proxmox.com" "$f" || continue; sed -i "/^Enabled:/d" "$f"; echo "Enabled: false" >> "$f"; done
sed -i "s|^deb https://enterprise.proxmox.com|# &|" /etc/apt/sources.list.d/*.list 2>/dev/null
printf 'Types: deb\\nURIs: http://download.proxmox.com/debian/pve\\nSuites: %s\\nComponents: pve-no-subscription\\nSigned-By: /usr/share/keyrings/proxmox-archive-keyring.gpg\\n' "$(. /etc/os-release && echo $VERSION_CODENAME)" > /etc/apt/sources.list.d/pve-no-subscription.sources
chmod 644 /etc/apt/sources.list.d/pve-no-subscription.sources`}</Box>
        </>
      )}
      <Typography variant="caption" sx={{ opacity: 0.7, display: 'block', mb: 0.5 }}>
        {t('inventoryPage.esxiMigration.installFailedShowOutput')}
      </Typography>
      <Box
        component="pre"
        sx={{
          m: 0, p: 1,
          bgcolor: 'background.default',
          borderRadius: 1,
          fontSize: 11,
          maxHeight: 200,
          overflow: 'auto',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-all',
        }}
      >{vcenterPreflight.installError.output}</Box>
      <NodeDownloadsHint downloads={COLD_NODE_DOWNLOADS} testId="mig-install-downloads-hint" />
    </Alert>
  ) : null

  // Shared install helper used by both the per-VM v2v dialog and the bulk
  // migration dialog. Runs the apt install on every requested node, captures
  // per-node responses so we can surface apt failures (e.g. 401 Unauthorized
  // on enterprise.proxmox.com when no subscription is attached) instead of
  // silently re-checking and showing the same red list, then re-runs preflight
  // and aggregates results with AND semantics. `action` picks the whole bundle
  // or the Windows Server 2025 backport alone (renderColdUnsupportedWindows).
  const runV2vInstall = React.useCallback(async (nodes: string[], action: 'install' | 'install-virt-v2v-backport' = 'install') => {
    setVcenterPreflight(prev => prev ? { ...prev, installing: true, installError: undefined } : prev)
    try {
      const installResponses = await Promise.all(nodes.map(async (node: string) => {
        const r = await fetch('/api/v1/migrations/preflight', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetConnectionId: migTargetConn, targetNode: node, action }),
        })
        const json = await r.json().catch(() => ({}))
        return { node, ok: r.ok && json.success !== false, output: String(json.output || ''), error: String(json.error || '') }
      }))

      const failedInstalls = installResponses.filter(r => !r.ok)
      let installError: { hintKey?: '401_enterprise'; output: string } | undefined

      if (failedInstalls.length > 0) {
        // The script's own reason (ui#1486: a download that failed, a copy that
        // does not match) first, then the raw output it would be buried in.
        const aggregated = failedInstalls.map(f => {
          const reasons = scriptReasons(`${f.error}\n${f.output}`)
          return `=== ${f.node} ===\n${reasons.map(r => `${r}\n`).join('')}${f.error || '(no error string)'}\n${f.output.slice(-2000)}`
        }).join('\n\n')
        // Match the full URL form ("https://enterprise.proxmox.com") rather
        // than the bare substring so an apt error mentioning a third-party
        // mirror that happens to contain "enterprise.proxmox.com" in a path
        // (e.g. evil.example.com/enterprise.proxmox.com/...) does not trigger
        // the subscription-required hint. The PVE enterprise repo only
        // serves HTTPS, so includes() on the full URL prefix is enough.
        const looks401Enterprise = /\b401\b/i.test(aggregated)
          && aggregated.includes('https://enterprise.proxmox.com')
        installError = {
          output: aggregated,
          hintKey: looks401Enterprise ? '401_enterprise' : undefined,
        }
      }

      const results = await Promise.all(nodes.map(async (node: string) => {
        const r2 = await fetch('/api/v1/migrations/preflight', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetConnectionId: migTargetConn, targetNode: node }),
        })
        return r2.json()
      }))

      const firstWithDisks = results.find((r: any) => r.detectedDisks && r.detectedDisks.length > 0)
      const firstWithStorages = results[0]
      setVcenterPreflight({
        checked: true,
        ok: results.every((r: any) => !(r.errors || []).length),
        installing: false,
        errors: [],
        virtV2vInstalled: results.every((r: any) => !!r.virtV2vInstalled),
        virtioWinInstalled: results.every((r: any) => !!r.virtioWinInstalled),
        nbdkitInstalled: results.every((r: any) => !!r.nbdkitInstalled),
        nbdcopyInstalled: results.every((r: any) => !!r.nbdcopyInstalled),
        guestfsToolsInstalled: results.every((r: any) => !!r.guestfsToolsInstalled),
        ovmfInstalled: results.every((r: any) => !!r.ovmfInstalled),
        ntfsCompressionPluginInstalled: results.every((r: any) => !!r.ntfsCompressionPluginInstalled),
        detectedDisks: firstWithDisks?.detectedDisks || [],
        tempStorages: firstWithStorages?.tempStorages || [],
        installError,
        virtV2v: mergeVirtV2vSupport(results.map((r: any) => r.virtV2v)),
      })
    } catch {
      setVcenterPreflight(prev => prev ? { ...prev, installing: false } : prev)
    }
  }, [migTargetConn, setVcenterPreflight])

  // Source detail pre-flight, two consumers off one fetch:
  // - vSAN detection (direct ESXi only): block the migration upfront with a clear
  //   message rather than letting the user fill the form and hit submit before the
  //   backend throws. vCenter goes through v2v/NFC which handles vSAN natively, so
  //   its datastores are deliberately NOT collected (vSAN never blocks vCenter).
  // - CBT-fallback inputs (direct ESXi AND vCenter): snapshotCount, vmxVersion and
  //   the per-disk diskMode/sharing feed the warm-migration fallback warning below.
  // Hyper-V/Nutanix/XCP-ng sources are not VMware, so no fetch at all for them
  // (an XCP-ng connection id on the vmware route only ever fails), which also
  // keeps the VMware-specific CBT-fallback warning below silent for them.
  const [sourceDatastores, setSourceDatastores] = useState<string[]>([])
  const [sourceDatastoresLoading, setSourceDatastoresLoading] = useState(false)
  // The review step (#317) reads the hardware, the disk list and the NIC list
  // from the same answer: `disks` and `nics` are parsed server side in the
  // order the pipelines index them.
  const [sourceVmDetail, setSourceVmDetail] = useState<(Omit<ReviewSource, 'disks'> & { snapshotCount: number; vmxVersion: string; guestDisks: GuestDiskUsage[]; disks: (ReviewSourceDisk & { diskMode?: string; sharing?: string })[] }) | null>(null)
  // Per-disk choices of the review step (#317, lot 2): target storage and
  // exclusion, one row per source disk. Local to this dialog rather than in
  // useMigrationOptions because the only way into the review step is
  // enterReview, which seeds the rows afresh from the source VM every time.
  const [migDisks, setMigDisks] = useState<ReviewDiskState[]>([])
  // Disk profile of both dialogs (ui#1331) and, in the bulk dialog, the MAC
  // policy (ui#1330) and the source network table (ui#1333). Reset each time
  // a dialog opens, so a choice made for one wave never carries over.
  const [migDiskProfile, setMigDiskProfile] = useState<DiskProfileState>(DEFAULT_DISK_PROFILE)
  const [bulkRegenerateMacs, setBulkRegenerateMacs] = useState(false)
  const [bulkNetworkRows, setBulkNetworkRows] = useState<BulkNetworkRow[]>([])
  React.useEffect(() => {
    if (!esxiMigrateVm && !bulkMigOpen) return
    setMigDiskProfile(DEFAULT_DISK_PROFILE)
    setBulkRegenerateMacs(false)
    setBulkNetworkRows([])
  }, [esxiMigrateVm, bulkMigOpen])
  const isVmwareSource = esxiMigrateVm?.hostType === 'vmware' || esxiMigrateVm?.hostType === 'vcenter'
  // Offline migration from VMware with the guest conversion off (#1575):
  // virt-v2v does not run, so none of its packages or OS limits apply.
  const migWindowsGuest = !!esxiMigrateVm?.guestOS?.toLowerCase().includes('win')
  const bulkWindowsGuest = (bulkMigHostInfo?.vms || []).some((vm: any) => bulkMigSelected.has(vm.vmid) && String(vm.guest_OS || vm.guestOS || '').toLowerCase().includes('win'))
  const coldSkipsV2v = coldSkipsConversion(esxiMigrateVm?.hostType, migType, migWindowsGuest, migConvertGuest)
  const bulkColdSkipsV2v = coldSkipsConversion(bulkMigHostInfo?.hostType, migType, bulkWindowsGuest, migConvertGuest)
  React.useEffect(() => {
    if (!esxiMigrateVm) { setSourceDatastores([]); setSourceVmDetail(null); setMigDisks([]); return }
    if (esxiMigrateVm.hostType === 'hyperv' || esxiMigrateVm.hostType === 'nutanix' || esxiMigrateVm.hostType === 'xcpng') {
      setSourceDatastores([])
      setSourceVmDetail(null)
      return
    }
    const isVcenterSource = esxiMigrateVm.hostType === 'vcenter'
    // Cancellation flag: switching the dialog to a source that takes an early
    // return above (Hyper-V, Nutanix, XCP-ng) leaves this request in flight, and
    // a late answer would repopulate sourceVmDetail for a VM that is no longer
    // selected, which would resurrect the VMware-only CBT-fallback warning.
    let cancelled = false
    setSourceDatastoresLoading(true)
    fetch(`/api/v1/vmware/${esxiMigrateVm.connId}/vms/${esxiMigrateVm.vmid}`)
      .then(r => r.json())
      .then(d => {
        if (cancelled) return
        const detail = d?.data
        // Normalised once: the review step sizes and labels the rows from
        // these, the CBT check below reads diskMode/sharing.
        const disks = (Array.isArray(detail?.disks) ? detail.disks : []).map((disk: any) => ({
          label: String(disk?.label || ''),
          capacityBytes: Number(disk?.capacityBytes) || 0,
          fileName: String(disk?.fileName || ''),
          diskMode: typeof disk?.diskMode === 'string' ? disk.diskMode : undefined,
          sharing: typeof disk?.sharing === 'string' ? disk.sharing : undefined,
        }))
        if (isVcenterSource) {
          setSourceDatastores([])
        } else {
          const names = [...new Set<string>(disks
            .map((disk: { fileName: string }) => /^\[([^\]]+)\]/.exec(disk.fileName || '')?.[1])
            .filter((n: string | undefined): n is string => !!n))]
          setSourceDatastores(names)
        }
        setSourceVmDetail(detail ? {
          snapshotCount: Number(detail.snapshotCount) || 0,
          vmxVersion: String(detail.vmxVersion || ''),
          disks,
          guestDisks: Array.isArray(detail.guestDisks) ? detail.guestDisks : [],
          numCPU: Number(detail.numCPU) || 0,
          numCoresPerSocket: Number(detail.numCoresPerSocket) || 0,
          sockets: Number(detail.sockets) || 0,
          memoryMB: Number(detail.memoryMB) || 0,
          nics: Array.isArray(detail.nics)
            ? detail.nics.map((n: any) => ({ label: String(n?.label || ''), type: String(n?.type || ''), macAddress: String(n?.macAddress || ''), network: String(n?.network || '') }))
            : [],
          hasVtpm: detail.hasVtpm === true,
          firmware: typeof detail.firmware === 'string' ? detail.firmware : undefined,
          el10: detail.el10 === true,
          guestOS: typeof detail.guestOS === 'string' ? detail.guestOS : undefined,
        } : null)
      })
      .catch(() => { if (!cancelled) { setSourceDatastores([]); setSourceVmDetail(null) } })
      .finally(() => { if (!cancelled) setSourceDatastoresLoading(false) })
    return () => { cancelled = true }
  }, [esxiMigrateVm?.connId, esxiMigrateVm?.vmid, esxiMigrateVm?.hostType])
  // Free space inside the guest, when this migration converts it (discussion 1657).
  const guestSpaceMatters = isVmwareSource && migConvertGuest && (migType === 'warm' || coldConversionApplies(esxiMigrateVm?.hostType, migType, migWindowsGuest))
  const guestSystemDrive = guestSpaceMatters ? reportedSystemDrive(sourceVmDetail?.guestDisks) : null
  const unknownSystemDrive = migWindowsGuest ? 'C:' : '/'
  const guestSpace = guestSpaceRow(t, { system: guestSystemDrive, unknownDrive: guestSpaceMatters && sourceVmDetail ? unknownSystemDrive : null, warm: migType === 'warm' })
  // The conversion tools, once all there: one line of the checks panel. What is
  // missing keeps its own block, with the install buttons.
  const v2vRuns = !coldSkipsV2v && ((esxiMigrateVm?.hostType === 'vcenter' && migType !== 'warm') || esxiMigrateVm?.hostType === 'hyperv'
    || esxiMigrateVm?.hostType === 'nutanix' || (migWindowsGuest && migType === 'cold'))
  const v2vNodeCount = migTargetNode === '__auto__' ? migNodeOptions.filter(o => o.connId === migTargetConn && o.status === 'online').length : null
  const v2vToolsRow = v2vRuns && vcenterPreflight?.checked && !v2vDepsMissing(vcenterPreflight, migWindowsGuest)
    ? toolsReadyRow(t, migTargetNode, v2vNodeCount)
    : null
  const sourceVsanDatastores = sourceDatastores.filter(n => n.toLowerCase().includes('vsan'))
  const vsanBlocksMigration = sourceVsanDatastores.length > 0
  // Only the file-based types are impossible on vSAN; warm reads through VDDK.
  // See migrationGuards for the why and for the run that proved it.
  const vsanBlocksSelectedType = vsanBlocksMigrationType(vsanBlocksMigration, migType)

  // Warm CBT-fallback verdict (only meaningful when migType === 'warm'): mirrors
  // runWarmMigration's planning-time decision (`useCbt = eligible && snapshotCount
  // === 0`). When CBT is unavailable the engine falls back to the checksum
  // block-diff, which shuts the source down BEFORE the copy — the user must know
  // that before launching, not from the job log at minute 0. Warning only; the
  // launch stays enabled.
  const warmCbtFallbackCause = React.useMemo<'Snapshot' | 'HwVersion' | 'DiskMode' | null>(() => {
    if (!sourceVmDetail) return null
    if (sourceVmDetail.snapshotCount > 0) return 'Snapshot'
    const elig = cbtEligibility({ hwVersion: sourceVmDetail.vmxVersion || '', disks: sourceVmDetail.disks })
    if (elig.eligible) return null
    return (elig.reason || '').startsWith('hardware version') ? 'HwVersion' : 'DiskMode'
  }, [sourceVmDetail])

  // Source connection subType, needed only to tell an XAPI (direct pool) XCP-ng
  // connection from an XO one: warm is offered for the first and refused for the
  // second (see warmAllowedFor). Both callers forward it (`connSubType` on
  // esxiMigrateVm, and on bulkMigHostInfo straight from the inventory payload),
  // so the value below is normally the prop, `null` included: null is a real
  // answer (the connection stores no subType) and needs no request. Only a
  // caller that omits the field entirely leaves it `undefined`, and only then,
  // and only for an XCP-ng source, is the connection read back. The answer is
  // keyed by connection id so a verdict taken for a previously opened VM is
  // never read against another pool.
  // The two migrate dialogs never open together, so the single-VM source wins
  // whenever its dialog is up and the bulk host info serves otherwise.
  const migSourceHostType: string | undefined = esxiMigrateVm ? esxiMigrateVm.hostType : bulkMigHostInfo?.hostType
  const migSourceConnId: string | null = (esxiMigrateVm ? esxiMigrateVm.connId : bulkMigHostInfo?.connectionId) ?? null
  const migSourceSubTypeProp: string | null | undefined = esxiMigrateVm ? esxiMigrateVm.connSubType : bulkMigHostInfo?.connSubType
  const [migSourceSubTypeProbe, setMigSourceSubTypeProbe] = useState<{ connId: string; subType: string | null } | null>(null)
  React.useEffect(() => {
    if (migSourceHostType !== 'xcpng' || !migSourceConnId || migSourceSubTypeProp !== undefined) {
      setMigSourceSubTypeProbe(null)
      return
    }
    let cancelled = false
    fetch(`/api/v1/connections/${encodeURIComponent(migSourceConnId)}`, { cache: 'no-store' })
      .then(r => r.json())
      .then((d: { data?: { subType?: string | null }; subType?: string | null }) => {
        if (!cancelled) setMigSourceSubTypeProbe({ connId: migSourceConnId, subType: d?.data?.subType ?? d?.subType ?? null })
      })
      .catch(() => { if (!cancelled) setMigSourceSubTypeProbe({ connId: migSourceConnId, subType: null }) })
    return () => { cancelled = true }
  }, [migSourceHostType, migSourceConnId, migSourceSubTypeProp])
  // Each dialog resolves against its OWN connection: the prop when it is there,
  // otherwise the probe, and only if the probe was taken for that same connection
  // id. Sharing one resolved value would let a mounted single-VM dialog decide
  // for the bulk one.
  const resolveConnSubType = (connSubType: string | null | undefined, connId: string | null | undefined): string | null =>
    connSubType !== undefined
      ? connSubType
      : (connId && migSourceSubTypeProbe?.connId === connId ? migSourceSubTypeProbe.subType : null)
  const singleWarmAllowed = warmAllowedFor({
    hostType: esxiMigrateVm?.hostType,
    connSubType: resolveConnSubType(esxiMigrateVm?.connSubType, esxiMigrateVm?.connId),
  })
  const bulkWarmAllowed = warmAllowedFor({
    hostType: bulkMigHostInfo?.hostType,
    connSubType: resolveConnSubType(bulkMigHostInfo?.connSubType, bulkMigHostInfo?.connectionId),
  })

  // Warm migration go/no-go. Probes the chosen target node for the runtime the
  // engine needs, which follows the source: nbdkit + vddk plugin + nbd-client +
  // the Broadcom VDDK for VMware, nbdkit + its nbd plugin + nbd-client for
  // XCP-ng. It resolves the node exactly as runWarmMigration does so the verdict matches the
  // engine's planning-time backstop. Node prep is the operator's job (documented);
  // this only fast-fails a doomed launch. Cluster-auto ('__auto__') can't be probed
  // before the node is resolved, so it's skipped (the engine backstop still covers it).
  // The verdict carries the target it was taken for (`key`), so a stale result from a
  // previously selected node is never mistaken for the current selection.
  // `kind` says which probe answered: 'vddk' for a VMware/vCenter source,
  // 'nbd' for an XCP-ng one (nbdkit + its nbd plugin + nbd-client, no VDDK and
  // nothing to install from the Enterprise repo). It drives which remediation
  // the not-ready alert offers.
  type WarmSpace = { storage: string; availableBytes: number; requiredBytes: number; sufficient: boolean; error?: string }
  // roadmap#53: VMkernel adapters of the ESXi host the source VM runs on, with
  // their service tags, so the copy can be pinned to one of them. Read for the
  // single-VM dialog on any VMware source, and for a bulk batch only when the
  // source is a standalone host (every VM of the batch then shares the same
  // adapters); a vCenter batch spans hosts, so it keeps each host's default.
  type CopyVnic = { device: string; address: string; subnetMask?: string; portgroup?: string; mtu?: number; services: string[] }
  type CopyInterfaces = { hostName: string; source: 'vcenter' | 'esxi'; defaultDevice?: string; vnics: CopyVnic[] }
  const copyIfaceVm = ((): { connId: string; vmid: string } | null => {
    if (esxiMigrateVm) return isVmwareSource ? { connId: esxiMigrateVm.connId, vmid: esxiMigrateVm.vmid } : null
    if (!bulkMigOpen || bulkMigHostInfo?.hostType !== 'vmware') return null
    const first = (bulkMigHostInfo.vms || []).find((vm: any) => bulkMigSelected.has(vm.vmid))
    return first ? { connId: bulkMigHostInfo.connectionId, vmid: first.vmid } : null
  })()
  // Fetched by URL, like the warm preflight below: the answer is keyed on the
  // URL so a VM switch never shows the previous host's adapters.
  const copyIfaceUrl = migType === 'warm' && copyIfaceVm ? `/api/v1/vmware/${copyIfaceVm.connId}/vms/${encodeURIComponent(copyIfaceVm.vmid)}/copy-interfaces` : null
  const [copyIfaceState, setCopyIfaceState] = useState<{ url: string; loading: boolean; data?: CopyInterfaces; error?: string } | null>(null)
  React.useEffect(() => {
    if (!copyIfaceUrl) { setCopyIfaceState(null); return }
    let cancelled = false
    setCopyIfaceState({ url: copyIfaceUrl, loading: true })
    fetch(copyIfaceUrl)
      .then(r => r.json())
      .then((d: { data?: CopyInterfaces; error?: string }) => { if (!cancelled) setCopyIfaceState({ url: copyIfaceUrl, loading: false, data: d.data, error: d.data ? undefined : (d.error || 'no answer') }) })
      .catch((e: any) => { if (!cancelled) setCopyIfaceState({ url: copyIfaceUrl, loading: false, error: String(e?.message || e) }) })
    return () => { cancelled = true }
  }, [copyIfaceUrl])
  const copyIfaceCurrent = copyIfaceState && copyIfaceState.url === copyIfaceUrl ? copyIfaceState : null
  const copyIfaces = copyIfaceCurrent?.data
  const copyIfacesLoading = !!copyIfaceUrl && (!copyIfaceCurrent || copyIfaceCurrent.loading)
  const copyIfaceError = copyIfaceCurrent?.error
  // The adapter the copy will use: the operator's pick, else the host default.
  const copyVnic = copyIfaces ? copyIfaces.vnics.find(v => v.device === (migCopyVmk || copyIfaces.defaultDevice)) : undefined
  const showCopyVmk = migType === 'warm' && !!copyIfaceVm

  // #946: the source's own vSphere version, checked against the VDDK generation
  // found on the node. Values only, never the route's sentence: the wording below
  // is composed from the catalogue so it follows the operator's language.
  type WarmSource = { sourceVersion: string; vddkMajor?: number; minVersion: string; absoluteMin: string; blocked: boolean; warning: boolean }
  // roadmap#53: can the node reach the VMkernel adapter the copy goes through?
  type WarmCopyReach = { address: string; ports: Record<string, boolean>; ok: boolean; error?: string; vcenter?: { host: string; resolved: boolean; open: boolean } }
  const [warmPreflight, setWarmPreflight] = useState<{ key: string; loading: boolean; ok: boolean; missing: string[]; kind: 'nbd' | 'vddk'; error?: string; setupAvailable?: boolean; libdir?: string; osUnsupported?: boolean; debianMajor?: number; space?: WarmSpace; source?: WarmSource; copy?: WarmCopyReach; guestConversion?: GuestConversionReadiness } | null>(null)
  // Bumped after a successful automated node setup so this effect re-runs and
  // the go/no-go flips to ready without the user having to reselect the node.
  const [warmPreflightRefresh, setWarmPreflightRefresh] = useState(0)
  React.useEffect(() => {
    if (!singleWarmAllowed || migType !== 'warm' || !migTargetConn || !migTargetNode || migTargetNode === '__auto__') {
      setWarmPreflight(null)
      return
    }
    // The storage is part of the key: the free-space verdict below belongs to
    // one storage, and switching storage must re-run the check.
    // The copy address too (roadmap#53): the reachability verdict belongs to
    // one adapter, and picking another must re-run the probe.
    const key = `${migTargetConn}::${migTargetNode}::${migTargetStorage}::${copyVnic?.address ?? ''}`
    // Which runtime the node needs follows the source, so the expected kind is
    // known before the answer comes back: it keeps the loading and network-error
    // states on the right remediation instead of defaulting to the VDDK one.
    const expectedKind: 'nbd' | 'vddk' = esxiMigrateVm?.hostType === 'xcpng' ? 'nbd' : 'vddk'
    let cancelled = false
    setWarmPreflight({ key, loading: true, ok: false, missing: [], kind: expectedKind })
    fetch('/api/v1/migrations/preflight', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // sourceConnectionId picks the probe: an XCP-ng source is checked for the
      // NBD toolchain, everything else for the VDDK runtime.
      // targetStorage + requiredDiskBytes let the server compare the storage's
      // live free space with the source disks (same rule as the cold engine).
      // copyAddress / copyDirect: the VMkernel adapter the copy goes through
      // (chosen, or the host default), probed on 902 (and 443 for a direct
      // ESXi source) from the node (roadmap#53).
      body: JSON.stringify({ targetConnectionId: migTargetConn, targetNode: migTargetNode, action: 'warm-check', sourceConnectionId: esxiMigrateVm?.connId, targetStorage: migTargetStorage || undefined, requiredDiskBytes: esxiMigrateVm?.committed || 0, ...(copyVnic?.address && { sourceVmId: esxiMigrateVm?.vmid, copyVmk: copyVnic.device }) }),
    })
      .then(r => r.json())
      .then((d: { ok?: boolean; missing?: string[]; kind?: string; error?: string; vddkSetupAvailable?: boolean; libdir?: string; osUnsupported?: boolean; debianMajor?: number; space?: WarmSpace; source?: WarmSource; copy?: WarmCopyReach; guestConversion?: GuestConversionReadiness }) => {
        // vddkSetupAvailable: server-side boolean saying the automated "Prepare
        // this node" action can install OpenVDDK on this node (roadmap#177).
        if (!cancelled) setWarmPreflight({ key, loading: false, ok: !!d.ok, missing: d.missing || [], kind: d.kind === 'nbd' ? 'nbd' : 'vddk', error: d.error, setupAvailable: !!d.vddkSetupAvailable, libdir: d.libdir, osUnsupported: !!d.osUnsupported, debianMajor: d.debianMajor, space: d.space, source: d.source, copy: d.copy, guestConversion: d.guestConversion })
      })
      .catch(() => { if (!cancelled) setWarmPreflight({ key, loading: false, ok: false, missing: [], kind: expectedKind }) })
    return () => { cancelled = true }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- copyIfaces?.source only changes with copyVnic?.address
  }, [singleWarmAllowed, esxiMigrateVm?.hostType, esxiMigrateVm?.connId, esxiMigrateVm?.committed, migType, migTargetConn, migTargetNode, migTargetStorage, warmPreflightRefresh, copyVnic?.address])
  // Only trust the verdict when it belongs to the currently selected target. On a
  // node/connection switch the state briefly still holds the prior target's result
  // (the effect re-runs after render); ignoring a mismatched key stops a stale "ready"
  // from re-enabling the launch against a node that has not passed the current check.
  const warmPreflightCurrent =
    warmPreflight && warmPreflight.key === `${migTargetConn}::${migTargetNode}::${migTargetStorage}::${copyVnic?.address ?? ''}` ? warmPreflight : null
  // Reachability verdict of the copy adapter; null while loading or when no adapter is known. Blocks the launch on its own.
  const warmCopyUnreachable = warmPreflightCurrent && !warmPreflightCurrent.loading && warmPreflightCurrent.copy && !warmPreflightCurrent.copy.ok ? warmPreflightCurrent.copy : null
  // The readiness panel's short form: what does not answer; the field below says what to do.
  const warmCopyRowDetail = (c: WarmCopyReach): string => {
    if (c.error) return t('inventoryPage.esxiMigration.warmPrereqCopyProbeFailed', { error: c.error })
    const items = [
      ...(c.vcenter && !c.vcenter.open ? [`vCenter ${c.vcenter.host}:443`] : []),
      ...Object.entries(c.ports).filter(([, open]) => !open).map(([p]) => `${c.address}:${p}`),
    ]
    return t('inventoryPage.esxiMigration.warmPrereqCopyUnreachable', { items: items.join(', ') })
  }
  // Why the copy adapter is unreachable, for the field.
  const warmCopyUnreachableText = (c: WarmCopyReach): string => {
    if (c.error) return t('inventoryPage.esxiMigration.copyVmkProbeFailed', { address: c.address, error: c.error })
    // roadmap#175: on a vCenter source the node must also reach the vCenter on 443.
    const vc = c.vcenter && !c.vcenter.open ? c.vcenter : null
    const vcKey = vc?.resolved ? 'inventoryPage.esxiMigration.copyVcenterUnreachable' : 'inventoryPage.esxiMigration.copyVcenterUnresolved'
    const closed = Object.entries(c.ports).filter(([, open]) => !open).map(([p]) => p)
    return [
      ...(vc ? [t(vcKey, { node: migTargetNode, host: vc.host })] : []),
      ...(closed.length ? [t('inventoryPage.esxiMigration.copyVmkUnreachable', { address: c.address, ports: closed.join(', ') })] : []),
      ...(hostedCloudShape(c) ? [t('inventoryPage.esxiMigration.copyHostedCloudHint')] : []),
    ].map(sentence => (/[.!?]$/.test(sentence) ? sentence : `${sentence}.`)).join(' ')
  }
  // Cold vCenter source: can the node reach the address the disks are
  // downloaded from (lib/migration/cold-source-reach)? Tested on a powered-off
  // VM with a test export lease, from the node picked; "Auto" is left to the
  // job's own probe. Keyed on the target so a stale verdict never gates another node.
  const coldSourceKey = esxiMigrateVm?.hostType === 'vcenter' && migType === 'cold' && migTargetConn && migTargetNode && migTargetNode !== '__auto__'
    && !(esxiMigrateVm?.status === 'running' || esxiMigrateVm?.status === 'poweredOn')
    ? `${migTargetConn}::${migTargetNode}::${esxiMigrateVm?.connId}::${esxiMigrateVm?.vmid}`
    : null
  // The answer is kept with its key: a key without its answer is a check in flight.
  const [coldSourceReach, setColdSourceReach] = useState<{ key: string; reach: ColdSourceReach | null } | null>(null)
  React.useEffect(() => {
    if (!coldSourceKey) return
    let cancelled = false
    fetch('/api/v1/migrations/preflight', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetConnectionId: migTargetConn, targetNode: migTargetNode, action: 'cold-source-check', sourceConnectionId: esxiMigrateVm?.connId, sourceVmId: esxiMigrateVm?.vmid }),
    })
      .then(r => (r.ok ? r.json() : null))
      .then(d => { if (!cancelled) setColdSourceReach({ key: coldSourceKey, reach: d && typeof d.status === 'string' ? d : null }) })
      .catch(() => { if (!cancelled) setColdSourceReach({ key: coldSourceKey, reach: null }) })
    return () => { cancelled = true }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the key carries every input
  }, [coldSourceKey])
  const coldSourceCurrent: ColdSourceReachState | null = coldSourceKey
    ? { key: coldSourceKey, loading: coldSourceReach?.key !== coldSourceKey, reach: coldSourceReach?.key === coldSourceKey ? coldSourceReach.reach : null }
    : null

  // Free-space verdict for the selected storage; undefined while loading or when
  // no storage is chosen yet. Blocks the launch on its own, independently of ok.
  const warmSpaceShort = warmPreflightCurrent && !warmPreflightCurrent.loading && warmPreflightCurrent.space && !warmPreflightCurrent.space.sufficient ? warmPreflightCurrent.space : null

  // #317 lot 2: in the review step of a warm VMware migration the disks may
  // land on several storages, so the free space is checked per storage with
  // the source's committed size apportioned to the kept disks (storage-space
  // action of the preflight route). Keyed on the needs and debounced, so a
  // row edit re-runs the check once the operator stops; the launch waits for
  // a current verdict, like the step-1 check. Cluster-auto is not gated, as
  // in step 1 (the engine backstop covers it).
  const reviewSpaceNeeds = isVmwareSource && migStep === 'review' && migType === 'warm'
    ? warmSpaceNeeds(migDisks, sourceVmDetail, esxiMigrateVm?.committed || 0, migTargetStorage)
    : []
  const reviewSpaceKey = reviewSpaceNeeds.length > 0 && migTargetConn && migTargetNode && migTargetNode !== '__auto__'
    ? `${migTargetConn}::${migTargetNode}::${JSON.stringify(reviewSpaceNeeds)}`
    : ''
  const [reviewSpace, setReviewSpace] = useState<{ key: string; loading: boolean; spaces: WarmSpace[] } | null>(null)
  React.useEffect(() => {
    if (!reviewSpaceKey) { setReviewSpace(null); return }
    const key = reviewSpaceKey
    const needs = reviewSpaceNeeds
    let cancelled = false
    setReviewSpace({ key, loading: true, spaces: [] })
    // A storage the server could not answer for blocks like an unreadable one.
    const unanswered = (error: string): WarmSpace[] => needs.map(n => ({ storage: n.storage, availableBytes: 0, requiredBytes: n.requiredBytes, sufficient: false, error }))
    const timer = setTimeout(() => {
      fetch('/api/v1/migrations/preflight', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'storage-space', targetConnectionId: migTargetConn, targetNode: migTargetNode, needs }),
      })
        .then(r => r.json())
        .then((d: { spaces?: WarmSpace[]; error?: string }) => {
          if (!cancelled) setReviewSpace({ key, loading: false, spaces: Array.isArray(d?.spaces) ? d.spaces : unanswered(d?.error || 'no answer') })
        })
        .catch((e: any) => { if (!cancelled) setReviewSpace({ key, loading: false, spaces: unanswered(String(e?.message || e)) }) })
    }, 300)
    return () => { cancelled = true; clearTimeout(timer) }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the needs, connection and node are folded into the key
  }, [reviewSpaceKey])
  const reviewSpaceCurrent = reviewSpace && reviewSpace.key === reviewSpaceKey ? reviewSpace : null
  const reviewSpacePending = !!reviewSpaceKey && (!reviewSpaceCurrent || reviewSpaceCurrent.loading)
  const reviewSpaceShort = reviewSpaceCurrent && !reviewSpaceCurrent.loading ? reviewSpaceCurrent.spaces.filter(s => !s.sufficient) : []

  // Guest conversion at cutover (#1000): what the node still lacks for this
  // guest, from the warm check. Advisory: the cutover then keeps the
  // compatible hardware, so the launch is never blocked on it.
  const conversionMissing = (() => {
    const gc = warmPreflightCurrent?.guestConversion
    if (!gc || warmPreflightCurrent?.loading || !migConvertGuest || migType !== 'warm' || !(isVmwareSource || esxiMigrateVm?.hostType === 'xcpng')) return []
    return /windows/i.test(sourceVmDetail?.guestOS || esxiMigrateVm?.guestOS || '') ? gc.windows : gc.linux
  })()
  // The conversion writes on the node itself (/var/tmp, or /tmp): a node
  // without the room would lose it at the cutover, with the source off.
  const conversionSpace = migConvertGuest && migType === 'warm' && !warmPreflightCurrent?.loading && (isVmwareSource || esxiMigrateVm?.hostType === 'xcpng')
    ? warmPreflightCurrent?.guestConversion?.space : undefined
  const conversionSpaceShort = conversionSpace && !conversionSpace.ok ? conversionSpace : null
  // #1173: a Windows release the node's virt-v2v does not know (Server 2025
  // on the stock 2.6.0 of PVE 9) gets no driver, the cutover skips its conversion.
  const conversionUnsupported = (() => {
    const gc = warmPreflightCurrent?.guestConversion
    if (!gc || warmPreflightCurrent?.loading || !migConvertGuest || migType !== 'warm' || !(isVmwareSource || esxiMigrateVm?.hostType === 'xcpng')) return null
    return windowsUnsupportedByVirtV2v(sourceVmDetail?.guestOS || esxiMigrateVm?.guestOS, gc.virtV2v)
  })()
  const [convPrep, setConvPrep] = useState<{ key: string; running: boolean; error?: string } | null>(null)
  const convPrepCurrent = convPrep && convPrep.key === `${migTargetConn}::${migTargetNode}` ? convPrep : null
  // The packages (virt-v2v-in-place, rhsrvany) come from the existing install
  // action, the Windows drivers from the background virtio-win download, the
  // same two steps the cold virt-v2v checklist offers. Then the check re-runs.
  const prepareConversionNode = React.useCallback(async (missing: string[]) => {
    const key = `${migTargetConn}::${migTargetNode}`
    setConvPrep({ key, running: true })
    try {
      await installGuestConversion(migTargetConn, migTargetNode, missing)
      setConvPrep(null)
      setWarmPreflightRefresh(n => n + 1)
    } catch (e) {
      setConvPrep({ key, running: false, error: e instanceof Error ? e.message : String(e) })
    }
  }, [migTargetConn, migTargetNode])
  // Everything the target node still lacks for this warm run, in ONE panel: one
  // row per missing piece (the warm runtime, the guest conversion), each with
  // its own small action on the right, the setup guide reduced to a link. Two
  // full alerts with paragraphs and big buttons, interleaved with the switches,
  // read as clutter.
  const prereqRow = (o: { testId: string; ok: boolean; label: string; detail: string; hint?: string; action?: React.ReactNode; below?: React.ReactNode }) => (
    <Box data-testid={o.testId} data-ok={o.ok ? 'true' : 'false'}>
      <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1.5 }}>
        <Box sx={{ minWidth: 0, display: 'flex', gap: 0.75, alignItems: 'flex-start' }}>
          <Box component="i" className={o.ok ? 'ri-checkbox-circle-fill' : 'ri-error-warning-fill'} sx={{ fontSize: 16, lineHeight: '20px', color: o.ok ? 'success.main' : 'warning.main', flexShrink: 0 }} />
          <Box sx={{ minWidth: 0 }}>
          <Typography variant="body2"><Box component="span" sx={{ fontWeight: 600 }}>{o.label}</Box> · {o.detail}</Typography>
          {o.hint && <Typography variant="caption" sx={{ display: 'block', opacity: 0.75 }}>{o.hint}</Typography>}
          </Box>
        </Box>
        {o.action && <Box sx={{ flexShrink: 0 }}>{o.action}</Box>}
      </Box>
      {o.below}
    </Box>
  )
  const prereqButton = (o: { label: string; running?: boolean; onClick: () => void; testId?: string }) => (
    <Button size="small" variant="outlined" color="warning" disabled={!!o.running} onClick={o.onClick} data-testid={o.testId}
      startIcon={o.running ? <CircularProgress size={12} color="inherit" /> : undefined}
      sx={{ textTransform: 'none', fontSize: 11, whiteSpace: 'nowrap', py: 0.25 }}>
      {o.label}
    </Button>
  )
  // Below the runtime row: the confirmation of "Prepare" (what lands where),
  // or why the preparation failed. Nothing in the other phases.
  const renderWarmSetupStep = (libdir: string | undefined) => {
    if (warmSetupCurrent?.phase === 'error') {
      return (
        <>
          <Typography variant="caption" sx={{ color: 'error.main', display: 'block', mt: 0.75 }}>
            {t('inventoryPage.esxiMigration.warmSetupFailed', { error: warmSetupCurrent.error || '' })}
          </Typography>
          <NodeDownloadsHint downloads={WARM_NODE_DOWNLOADS} testId="mig-warm-downloads-hint" />
        </>
      )
    }
    if (warmSetupCurrent?.phase !== 'confirm') return undefined
    return (
      <Box sx={{ mt: 0.75 }}>
        <Typography variant="caption" sx={{ display: 'block', opacity: 0.85, mb: 0.75 }}>
          {warmSetupConfirmText(libdir)}
        </Typography>
        <Stack direction="row" spacing={1}>
          <Button size="small" color="warning" variant="contained" onClick={runWarmNodeSetup} sx={{ textTransform: 'none', fontSize: 11 }}>
            {t('inventoryPage.esxiMigration.warmSetupConfirm')}
          </Button>
          <Button size="small" color="inherit" onClick={() => setWarmSetup(null)} sx={{ textTransform: 'none', fontSize: 11 }}>
            {t('inventoryPage.esxiMigration.warmSetupCancel')}
          </Button>
        </Stack>
      </Box>
    )
  }
  const renderWarmPrereqs = () => {
    const pf = warmPreflightCurrent
    if (!pf) return null
    const nodeMissing = !pf.ok
    const canPrepare = pf.kind !== 'nbd' && !!pf.setupAvailable && !pf.osUnsupported
    const setupRunning = warmSetupCurrent?.phase === 'running'
    // The conversion row shows whenever the conversion is asked for and the node
    // was probed for it, ready or not, like the runtime row: the operator sees
    // what was checked, not only what failed.
    const conversionChecked = !!pf.guestConversion && migConvertGuest && (isVmwareSource || esxiMigrateVm?.hostType === 'xcpng')
    // The copy adapter's reachability belongs to the same go/no-go: a node
    // that cannot reach the source must not read "ready" next to the red field.
    const copyRow = pf.copy && !pf.loading ? pf.copy : null
    const allOk = !nodeMissing && conversionMissing.length === 0 && !conversionSpaceShort && !warmCopyUnreachable
    // Something to install reads "Missing on"; a node complete that cannot reach the source, or has no room to convert, reads "cannot run".
    let warmPrereqTitleKey = 'inventoryPage.esxiMigration.warmPrereqTitleReady'
    if (!allOk) warmPrereqTitleKey = nodeMissing || conversionMissing.length > 0 ? 'inventoryPage.esxiMigration.warmPrereqTitle' : 'inventoryPage.esxiMigration.warmPrereqTitleBlocked'
    const libName = pf.libdir === OPENVDDK_DEFAULT_LIBDIR ? `OpenVDDK ${OPENVDDK_KIT.version}` : 'VDDK'
    const runtimeLib = pf.kind === 'nbd'
      ? t('inventoryPage.esxiMigration.warmPrereqRuntimeReadyNbd')
      : t('inventoryPage.esxiMigration.warmPrereqRuntimeReady', { lib: libName })
    return (
      <Alert
        severity={allOk && !guestSpace ? 'success' : 'warning'}
        sx={{ fontSize: 12, '& .MuiAlert-message': { width: '100%' } }}
        icon={<i className={allOk && !guestSpace ? 'ri-checkbox-circle-line' : 'ri-error-warning-line'} style={{ fontSize: 18 }} />}
        data-testid="mig-warm-prereqs"
      >
        <Typography variant="body2" sx={{ fontWeight: 600, mb: 1 }}>
          {t(warmPrereqTitleKey, { node: migTargetNode })}
        </Typography>
        <Stack spacing={1.25}>
          {!nodeMissing && prereqRow({
            testId: 'mig-warm-prereq-runtime',
            ok: true,
            label: t('inventoryPage.esxiMigration.warmPrereqRuntime'),
            detail: runtimeLib,
          })}
          {nodeMissing && prereqRow({
            testId: 'mig-warm-prereq-runtime',
            ok: false,
            label: t('inventoryPage.esxiMigration.warmPrereqRuntime'),
            // Debian < 13 cannot be prepared at all (nbdkit-plugin-vddk is only
            // packaged from Debian 13 / PVE 9 on): the version verdict replaces the
            // missing list and no action is offered. The NBD path (XCP-ng) has no
            // such floor and nothing to install from here: one apt line.
            detail: pf.kind !== 'nbd' && pf.osUnsupported
              ? t('inventoryPage.esxiMigration.warmPrepNeedsPve9', { debian: String(pf.debianMajor ?? ''), pve: String((pf.debianMajor ?? 13) - 4) })
              : t('inventoryPage.esxiMigration.warmPrereqMissing', { items: pf.missing.join(', ') }),
            hint: pf.kind === 'nbd' ? t('inventoryPage.esxiMigration.warmPreflightNbdHint') : undefined,
            action: canPrepare && warmSetupCurrent?.phase !== 'confirm'
              ? prereqButton({
                  label: setupRunning ? t('inventoryPage.esxiMigration.warmPrereqPreparing') : t('inventoryPage.esxiMigration.warmPrereqPrepare'),
                  running: setupRunning,
                  onClick: () => setWarmSetup({ key: warmSetupKey, phase: 'confirm' }),
                  testId: 'mig-warm-prepare',
                })
              : undefined,
            // OpenVDDK provisioning (roadmap#177) installs apt packages, may add
            // the Debian contrib source and writes under /usr/lib: confirm first.
            below: canPrepare ? renderWarmSetupStep(pf.libdir) : undefined,
          })}
          {copyRow && prereqRow({
            testId: 'mig-warm-prereq-copy',
            ok: copyRow.ok,
            label: t('inventoryPage.esxiMigration.warmPrereqCopy'),
            detail: copyRow.ok
              ? t('inventoryPage.esxiMigration.warmPrereqCopyReady', { address: copyRow.address, ports: Object.keys(copyRow.ports).join(', ') })
              : warmCopyRowDetail(copyRow),
          })}
          {conversionChecked && conversionMissing.length === 0 && !conversionSpaceShort && prereqRow({
            testId: 'mig-convert-guest-ready',
            ok: true,
            label: t('inventoryPage.esxiMigration.warmPrereqConversion'),
            detail: conversionSpace?.ok
              ? t('inventoryPage.esxiMigration.warmPrereqConversionReadySpace', conversionSpaceValues(conversionSpace))
              : t('inventoryPage.esxiMigration.warmPrereqConversionReady'),
          })}
          {conversionMissing.length > 0 && prereqRow({
            testId: 'mig-convert-guest-missing',
            ok: false,
            label: t('inventoryPage.esxiMigration.warmPrereqConversion'),
            detail: t('inventoryPage.esxiMigration.warmPrereqMissing', { items: conversionMissing.join(', ') }),
            hint: t('inventoryPage.esxiMigration.warmPrereqConversionHint'),
            action: prereqButton({
              label: convPrepCurrent?.running ? t('inventoryPage.esxiMigration.convertGuestInstalling') : t('inventoryPage.esxiMigration.warmPrereqInstall'),
              running: convPrepCurrent?.running,
              onClick: () => { void prepareConversionNode(conversionMissing) },
              testId: 'mig-convert-guest-install',
            }),
            below: convPrepCurrent?.error ? (
              <>
                <Typography variant="caption" sx={{ color: 'error.main', display: 'block', mt: 0.5 }}>
                  {t('inventoryPage.esxiMigration.convertGuestInstallFailed', { error: convPrepCurrent.error })}
                </Typography>
                <NodeDownloadsHint downloads={COLD_NODE_DOWNLOADS} testId="mig-convert-downloads-hint" />
              </>
            ) : undefined,
          })}
          {conversionSpaceShort && prereqRow({
            testId: 'mig-convert-guest-space',
            ok: false,
            label: t('inventoryPage.esxiMigration.warmPrereqSpace'),
            detail: t('inventoryPage.esxiMigration.warmPrereqSpaceShort', conversionSpaceValues(conversionSpaceShort)),
            hint: t('inventoryPage.esxiMigration.warmPrereqSpaceHint', { dir: conversionSpaceShort.dir }),
            action: <RecheckButton onClick={() => setWarmPreflightRefresh(n => n + 1)} testId="mig-convert-guest-recheck" />,
          })}
          {guestSpace && <CheckLine row={guestSpace} />}
        </Stack>
        {nodeMissing && pf.kind !== 'nbd' && (
          <Link
            href="https://docs.proxcenter.io/automation/migration#warm-migration-node-setup"
            target="_blank"
            rel="noopener noreferrer"
            variant="caption"
            sx={{ display: 'inline-block', mt: 1, fontWeight: 600 }}
          >
            {t('inventoryPage.esxiMigration.warmPrereqGuide')}
          </Link>
        )}
      </Alert>
    )
  }
  // The info banner at the bottom of the config step, per source and type.
  const migrationInfoText = (): string => {
    const hostType = esxiMigrateVm?.hostType
    if (hostType === 'nutanix') return 'Cold migration only. Disks will be downloaded from Nutanix and converted via virt-v2v with automatic virtio driver injection.'
    if (hostType === 'hyperv') return 'Cold migration only. The Hyper-V SMB share is mounted on the target Proxmox node automatically, and the disks attached to the VM are read from the Hyper-V host.'
    if (hostType === 'vcenter') {
      return migType === 'warm'
        ? 'Warm migration: the source stays online while changed blocks are copied (CBT) over vCenter, then a short cutover does a clean guest shutdown before the final sync. No in-transit data loss. vSAN-backed disks are supported. Needs a block-storage target and the VDDK runtime on the Proxmox node.'
        : 'Cold migration: the source VM must be powered off. virt-v2v handles disk conversion and virtio driver injection automatically.'
    }
    if (hostType === 'xcpng' && migType === 'warm') return t('inventoryPage.esxiMigration.xcpngWarmMigrationInfo')
    // A direct ESXi host in warm mode used to fall through to the SSHFS Boot text.
    if (migType === 'warm') return t('inventoryPage.esxiMigration.migrationTypeWarmDesc')
    if (migType === 'cold') return t('inventoryPage.esxiMigration.coldMigrationInfo')
    return t('inventoryPage.esxiMigration.sshfsBootMigrationInfo')
  }
  const showMigrationInfo = migType !== 'cold' || esxiMigrateVm?.hostType === 'hyperv' || esxiMigrateVm?.hostType === 'nutanix' || isSourcePoweredOn(esxiMigrateVm?.status)
  // Warm go/no-go, at the bottom of the dialog (right above the launch button):
  // is the chosen target node provisioned with the VDDK runtime, can it convert
  // the guest? Mirrors the engine's planning-time preflight so a launch that
  // would fail is blocked here, with the missing pieces named.
  const renderWarmReadiness = () => {
    if (migType !== 'warm' || !warmPreflightCurrent) return null
    if (warmPreflightCurrent.loading) {
      return (
        <Alert severity="info" sx={{ fontSize: 12 }} icon={<CircularProgress size={16} />}>
          {t('inventoryPage.esxiMigration.warmPreflightChecking')}
        </Alert>
      )
    }
    if (warmPreflightCurrent.source?.blocked) {
      const source = warmPreflightCurrent.source
      return (
        /* #946: the node can be fully provisioned and the run still be
           impossible, because the VDDK reads the SOURCE and is supported
           only against its own vSphere release and the two before it. This
           replaces the node alert entirely: nothing about the node is wrong,
           and offering to prepare it again would send the operator nowhere. */
        <Alert severity="error" sx={{ fontSize: 12, '& .MuiAlert-message': { width: '100%' } }} icon={<i className="ri-close-circle-line" style={{ fontSize: 18 }} />}>
          <Typography variant="body2" sx={{ fontWeight: 600, mb: 0.5 }}>
            {t('inventoryPage.esxiMigration.warmSourceTooOldTitle')}
          </Typography>
          <Typography variant="body2" sx={{ mb: 0.5 }}>
            {t('inventoryPage.esxiMigration.warmSourceTooOld', {
              version: source.sourceVersion,
              min: source.absoluteMin,
            })}
          </Typography>
          {source.vddkMajor !== undefined && (
            <Typography variant="body2" sx={{ mb: 0.5 }}>
              {t('inventoryPage.esxiMigration.warmSourceNodeVddk', {
                vddk: String(source.vddkMajor),
                min: source.minVersion,
              })}
            </Typography>
          )}
          <Typography variant="body2">
            {t('inventoryPage.esxiMigration.warmSourceUseCold')}
          </Typography>
        </Alert>
      )
    }
    return renderWarmPrereqs()
  }
  // A Windows release the node's virt-v2v does not know (#1173), warm and cold:
  // on a PVE 9 node, ProxCenter's virt-v2v build that knows it can be installed
  // from here (virt-v2v-backport.ts), then the check re-runs.
  const renderUnsupportedWindows = (o: { message: string; release: string; backport?: boolean; installing: boolean; error?: string; onInstall: () => void; testId: string }) => (
    <Alert severity="warning" sx={{ fontSize: 12 }} data-testid={o.testId}>
      {o.message}
      {o.backport && (
        <>
          <Typography variant="caption" sx={{ display: 'block', mt: 0.5 }}>{t('inventoryPage.esxiMigration.virtV2vBackportOffer', { release: o.release })}</Typography>
          <Button size="small" variant="outlined" color="inherit" disabled={o.installing} onClick={o.onInstall} data-testid={`${o.testId}-install`}
            startIcon={o.installing ? <CircularProgress size={12} /> : <i className="ri-download-line" />}
            sx={{ mt: 1, textTransform: 'none', fontSize: 11 }}>
            {o.installing ? t('inventoryPage.esxiMigration.convertGuestInstalling') : t('inventoryPage.esxiMigration.virtV2vBackportInstall')}
          </Button>
        </>
      )}
      {o.error && (
        <>
          <Typography variant="caption" sx={{ display: 'block', mt: 0.5 }}>{t('inventoryPage.esxiMigration.convertGuestInstallFailed', { error: o.error })}</Typography>
          <NodeDownloadsHint downloads={[VIRT_V2V_BACKPORT_DEB]} testId={`${o.testId}-downloads-hint`} />
        </>
      )}
    </Alert>
  )
  const [backportPrep, setBackportPrep] = useState<{ key: string; running: boolean; error?: string } | null>(null)
  const backportPrepCurrent = backportPrep && backportPrep.key === `${migTargetConn}::${migTargetNode}` ? backportPrep : null
  const installWarmBackport = React.useCallback(async () => {
    const key = `${migTargetConn}::${migTargetNode}`
    setBackportPrep({ key, running: true })
    try {
      const r = await fetch('/api/v1/migrations/preflight', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetConnectionId: migTargetConn, targetNode: migTargetNode, action: 'install-virt-v2v-backport' }),
      })
      const d = await r.json().catch(() => ({}))
      if (!r.ok || d?.success === false) throw new Error(String(d?.error || d?.output || 'install failed').slice(-400))
      setBackportPrep(null)
      setWarmPreflightRefresh(n => n + 1)
    } catch (e) {
      setBackportPrep({ key, running: false, error: e instanceof Error ? e.message : String(e) })
    }
  }, [migTargetConn, migTargetNode])
  const renderConvertGuestReadiness = () => (
    <>
      {conversionUnsupported && renderUnsupportedWindows({
        message: t('inventoryPage.esxiMigration.convertGuestUnsupportedOs', { version: warmPreflightCurrent?.guestConversion?.virtV2v?.version ?? '', node: migTargetNode, release: conversionUnsupported.release, minVersion: conversionUnsupported.minVersion }),
        release: conversionUnsupported.release,
        backport: warmPreflightCurrent?.guestConversion?.virtV2v?.backport,
        installing: !!backportPrepCurrent?.running,
        error: backportPrepCurrent?.error,
        onInstall: () => { void installWarmBackport() },
        testId: 'mig-convert-guest-unsupported-os',
      })}
    </>
  )
  // Cold side (virt-v2v pipeline): the preflight of every node the migration
  // may land on, the backport installed on each of them, a failure shown by
  // the install error alert of the checklist.
  const renderColdUnsupportedWindows = (guestOs: string | undefined) => {
    const unsupported = windowsUnsupportedByVirtV2v(guestOs, vcenterPreflight?.virtV2v)
    if (!unsupported || !vcenterPreflight) return null
    const nodes = migTargetNode === '__auto__'
      ? migNodeOptions.filter((o: any) => o.connId === migTargetConn && o.status === 'online').map((o: any) => o.node)
      : [migTargetNode]
    return renderUnsupportedWindows({
      message: t('inventoryPage.esxiMigration.coldUnsupportedOs', { version: vcenterPreflight.virtV2v?.version ?? '', node: nodes.join(', '), release: unsupported.release, minVersion: unsupported.minVersion }),
      release: unsupported.release,
      backport: vcenterPreflight.virtV2v?.backport,
      installing: vcenterPreflight.installing,
      onInstall: () => { void runV2vInstall(nodes, 'install-virt-v2v-backport') },
      testId: 'mig-cold-unsupported-os',
    })
  }

  // Automated warm-node provisioning (Enterprise VDDK package). Offered inside
  // the not-ready alert only when the server reported a configured package
  // token. `phase` walks confirm -> running -> error; success clears the state
  // and bumps warmPreflightRefresh so the go/no-go above re-runs and flips to
  // ready. Keyed like warmPreflight so a pending confirm/error from a
  // previously selected target is never shown against another node.
  const [warmSetup, setWarmSetup] = useState<{ key: string; phase: 'confirm' | 'running' | 'error'; error?: string } | null>(null)
  const warmSetupConfirmText = useWarmSetupConfirmText()
  const warmSetupKey = `${migTargetConn}::${migTargetNode}`
  const warmSetupCurrent = warmSetup && warmSetup.key === warmSetupKey ? warmSetup : null
  const runWarmNodeSetup = React.useCallback(async () => {
    const key = `${migTargetConn}::${migTargetNode}`
    setWarmSetup({ key, phase: 'running' })
    try {
      const r = await fetch('/api/v1/migrations/warm-node-setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetConnectionId: migTargetConn, targetNode: migTargetNode }),
      })
      const d: { ok?: boolean; missing?: string[]; error?: string } = await r.json().catch(() => ({}))
      if (r.ok && d.ok) {
        setWarmSetup(null)
        setWarmPreflightRefresh(n => n + 1)
      } else {
        // Either the route failed (error) or the install ran but the node
        // still misses pieces (post-provision preflight not ok).
        setWarmSetup({
          key,
          phase: 'error',
          error: d.error || (d.missing?.length ? d.missing.join(', ') : `HTTP ${r.status}`),
        })
      }
    } catch (e) {
      setWarmSetup({ key, phase: 'error', error: e instanceof Error ? e.message : String(e) })
    }
  }, [migTargetConn, migTargetNode])

  // Post-migration qcow2 conversion (#595) only applies to thick `lvm` target
  // storages: since #587 their volumes are allocated raw, which forfeits
  // Proxmox snapshots unless converted afterwards. lvmthin cannot hold qcow2,
  // and ZFS/Ceph RBD snapshot natively, so the switch stays hidden there. The
  // storage listing the wizard already fetched carries `type`; the precise
  // snapshot-as-volume-chain check stays server-side. Both the switch below
  // and the request payloads gate on this, so a toggle left on for an earlier
  // LVM pick can never leak into a run against a storage it doesn't apply to.
  //
  // #317 lot 2: in the review step of a VMware migration the per-disk rows
  // decide which storages receive disks, so "thick LVM" means at least one
  // kept disk on an `lvm` storage; everywhere else (step 1, bulk, other
  // sources) the step-1 storage decides, as before.
  const storageTypeOf = (name: string): string | undefined => migStorages.find((s: any) => s.storage === name)?.type
  const inDiskReview = isVmwareSource && migStep === 'review'
  const reviewStorages = inDiskReview ? reviewDiskStorages(migDisks, migTargetStorage) : [migTargetStorage]
  const migTargetIsThickLvm = reviewStorages.some(s => storageTypeOf(s) === 'lvm')

  // Warm writes the target by byte offset, so a file-based storage is refused by
  // the engine at planning time. Both dialogs gate on this, since both can start
  // a warm run against the same storage picker.
  const migTargetStorageType: string | undefined = storageTypeOf(migTargetStorage)
  const warmStorageBlocked = warmNeedsBlockStorage(migType, migTargetStorageType)
  // Review step: the same rule per kept disk, named so the operator sees which
  // row to move or to leave out. efidisk0/tpmstate0 stay on the step-1 storage,
  // which warmStorageBlocked above already covers.
  const warmBlockedDisks = inDiskReview
    ? keptReviewDisks(migDisks).filter(d => warmNeedsBlockStorage(migType, storageTypeOf(d.storage))).map(d => ({ ...d, label: sourceVmDetail?.disks[d.index]?.label || `disk${d.index}`, type: storageTypeOf(d.storage) ?? '' }))
    : []
  // Cold temp space is sized by the worst case over the kept disks' targets:
  // one disk bound for a block storage is staged twice.
  const tempStorageTypeForCheck = tempStorageTypeFor(reviewStorages.map(storageTypeOf))
  // #742: helper line under the Target Storage selector, shared by the single VM
  // and the bulk dialog. It tells apart "still reading the node", "the read
  // failed" (with the reason the API returned plus a Retry, since the failure is
  // a timeout on a busy node) and "this node exposes no storage that accepts
  // disk images". Before, all three looked like the same empty locked field.
  const migStorageHelper = !migTargetNode ? null : migStoragesLoading ? (
    <FormHelperText sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
      <CircularProgress size={10} />
      {t('inventoryPage.esxiMigration.storagesLoading')}
    </FormHelperText>
  ) : migStoragesError ? (
    <FormHelperText sx={{ display: 'flex', alignItems: 'center', gap: 0.5, flexWrap: 'wrap' }}>
      <Box component="span">{t('inventoryPage.esxiMigration.storagesFailed')}</Box>
      <Box component="span" sx={{ opacity: 0.85 }}>{migStoragesError}</Box>
      <Link
        component="button"
        type="button"
        underline="always"
        onClick={retryMigStorages}
        sx={{ fontSize: 'inherit', lineHeight: 'inherit' }}
      >
        {t('inventoryPage.esxiMigration.retry')}
      </Link>
    </FormHelperText>
  ) : migStorages.length === 0 ? (
    <FormHelperText>{t('inventoryPage.esxiMigration.storagesEmpty')}</FormHelperText>
  ) : !migTargetStorage ? (
    <FormHelperText>{t('inventoryPage.esxiMigration.selectStorage')}</FormHelperText>
  ) : null
  // #663: the budget only governs the automatic decision. On a run held for
  // the operator the same field reads as the downtime aimed at: nothing
  // switches on it, the suggested sync interval and the cutover estimate are
  // measured against it.
  const showDowntimeBudget = migType === 'warm'
  const downtimeLabel = t(migManualCutover ? 'inventoryPage.esxiMigration.downtimeTarget' : 'inventoryPage.esxiMigration.downtimeBudget')
  const downtimeBudgetInvalid = showDowntimeBudget && !isDowntimeBudgetValid(migDowntimeBudget)
  // The source connection carries the default interval between two syncs of a
  // manual warm hold (Settings > Connections). It is read through a migration
  // route: the operator may not hold the right to open the connection itself.
  const { data: sourceSyncInterval } = useSWR<{ data?: { defaultSyncIntervalSec?: number | null } } | null>(
    migType === 'warm' && migManualCutover && migSourceConnId ? `/api/v1/migrations/sync-interval?sourceConnectionId=${encodeURIComponent(migSourceConnId)}` : null,
    (url: string) => fetch(url).then(r => (r.ok ? r.json() : null)),
    { revalidateOnFocus: false },
  )
  const sourceDefaultSyncIntervalSec = sourceSyncInterval?.data?.defaultSyncIntervalSec ?? null
  const syncIntervalIndex = syncIntervalStepIndex(migSyncIntervalSec ?? sourceDefaultSyncIntervalSec)

  // roadmap#45: the thick zeroing cap only applies where zeroing happens, a
  // thick LVM target. Empty keeps the cap of the target PVE connection
  // (Settings > Connections), read here so the field says what it is.
  const showZeroRateLimit = migType === 'warm' && migTargetIsThickLvm
  const zeroRateLimitInvalid = showZeroRateLimit && !isZeroRateLimitValid(migZeroRateLimit)
  // A copy rate cap typed but not valid ("1.5"): the fields keep the last valid value, so launching is held until it is fixed.
  const [copyRateFieldsValid, setCopyRateFieldsValid] = useState(true)
  const copyRateInvalid = migType === 'warm' && !copyRateFieldsValid
  // The target connection carries the migration settings of its cluster: the
  // zeroing cap (roadmap#45) and the post-copy integrity check (roadmap#1).
  const { data: targetConnection } = useSWR<{ data?: { warmZeroRateLimitMBps?: number | null; integrityCheckEnabled?: boolean | null; integrityRegionCount?: number | null; integrityRegionSizeMiB?: number | null; migrationMaxParallel?: number | null; migrationMaxPerNode?: number | null } }>(
    migTargetConn ? `/api/v1/connections/${encodeURIComponent(migTargetConn)}` : null,
    (url: string) => fetch(url).then(r => (r.ok ? r.json() : null)),
    { revalidateOnFocus: false },
  )
  const zeroRateGlobalDefault = describeZeroRateLimit(targetConnection?.data?.warmZeroRateLimitMBps)
  // Bulk limits of the target cluster (ui#1332): the slider goes up to its
  // cluster limit, and the scheduler holds each start to the per-node one.
  const bulkTargetLimits = effectiveMigrationLimits(targetConnection?.data ?? null, null)
  const bulkConcurrency = clampBulkConcurrency(migBulkConcurrency, bulkTargetLimits.cluster)

  // Post-copy integrity check (roadmap#1): what it adds to this migration, from
  // the target cluster's settings. In warm it runs at cutover, the source off,
  // so the time is part of the downtime. Not on XCP-ng (its own sample check).
  const integrity = integritySettingsFromConnection(targetConnection?.data)
  const integritySeconds = estimateIntegritySecondsPerDisk(integrity)
  let integrityNoteKey = 'inventoryPage.esxiMigration.integrityNoteOff'
  if (integrity.enabled) integrityNoteKey = migType === 'warm' ? 'inventoryPage.esxiMigration.integrityNoteWarm' : 'inventoryPage.esxiMigration.integrityNote'
  const renderIntegrityNote = (hostType: string | undefined) => migTargetConn && hostType !== 'xcpng' && (
    <Box sx={{ display: 'flex', alignItems: 'flex-start', gap: 0.75, px: 0.5 }} data-testid="migration-integrity-note">
      <Box component="i" className={integrity.enabled ? 'ri-shield-check-line' : 'ri-shield-line'} sx={{ fontSize: 16, mt: '1px', color: integrity.enabled ? 'success.main' : 'warning.main' }} />
      <Typography variant="caption" sx={{ color: integrity.enabled ? 'text.secondary' : 'warning.main' }}>
        {t(integrityNoteKey, { seconds: integritySeconds })}
      </Typography>
    </Box>
  )

  // Rendered identically by the single-VM and the bulk dialog. Kept as one
  // helper rather than two copies of the same JSX: an identical block repeated
  // in both dialogs is what trips the new-code duplication gate.
  const renderQcow2ConvertSwitch = () => migTargetIsThickLvm && (
    <FormControlLabel
      control={<Switch size="small" checked={migConvertToQcow2} onChange={(_, v) => setMigConvertToQcow2(v)} />}
      label={
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
          <Typography variant="body2">{t('inventoryPage.esxiMigration.convertDisksToQcow2')}</Typography>
          <MuiTooltip title={t('inventoryPage.esxiMigration.convertDisksToQcow2Tooltip')} arrow placement="top" slotProps={tooltipSlotProps}>
            <i className="ri-question-line" style={{ fontSize: 14, opacity: 0.6 }} />
          </MuiTooltip>
        </Box>
      }
    />
  )

  // EL10 guests and the x86-64 level of the target cluster (#1000). An EL10
  // guest (RHEL 10 family) is built for x86-64-v3: the dialogs preselect it,
  // and say so when a lower model is picked; a node of the target cluster
  // below the chosen level can neither start the VM nor take it in a
  // migration. Both are warnings: the operator decides.
  const [clusterCpuLevels, setClusterCpuLevels] = useState<{ conn: string; nodes: { node: string; level: number | null }[] } | null>(null)
  React.useEffect(() => {
    if (!migTargetConn || (!esxiMigrateVm && !bulkMigOpen)) return
    if (clusterCpuLevels?.conn === migTargetConn) return
    let cancelled = false
    fetch('/api/v1/migrations/preflight', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'cpu-levels', targetConnectionId: migTargetConn, targetNode: migTargetNode || '__auto__' }),
    })
      .then(r => r.json())
      .then(d => { if (!cancelled) setClusterCpuLevels({ conn: migTargetConn, nodes: Array.isArray(d?.nodes) ? d.nodes : [] }) })
      .catch(() => {})
    return () => { cancelled = true }
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the levels belong to the connection only
  }, [migTargetConn, !!esxiMigrateVm, bulkMigOpen])
  // The selected VMs of the bulk dialog, for its network table (ui#1333).
  const bulkSelectedVmids = React.useMemo(
    () => (bulkMigHostInfo?.vms || []).filter((vm: any) => bulkMigSelected.has(vm.vmid)).map((vm: any) => String(vm.vmid)),
    [bulkMigHostInfo, bulkMigSelected],
  )
  const bulkEl10Names: string[] = bulkMigOpen
    ? (bulkMigHostInfo?.vms || []).filter((vm: any) => bulkMigSelected.has(vm.vmid) && vm.el10 === true).map((vm: any) => String(vm.name))
    : []
  const singleEl10Names: string[] = sourceVmDetail?.el10 ? [esxiMigrateVm?.name || ''] : []
  // Preselect x86-64-v3 once per source read (single VM) or per opening (batch);
  // a later pick by the operator is never overridden.
  React.useEffect(() => { if (sourceVmDetail?.el10) setMigCpuType(EL10_CPU_TYPE) }, [sourceVmDetail, setMigCpuType])
  // The parent resets the options when the batch dialog opens, after this
  // component's effects ran: the preselection waits for that reset to land.
  const [bulkEl10Pending, setBulkEl10Pending] = useState(false)
  React.useEffect(() => { setBulkEl10Pending(bulkMigOpen) }, [bulkMigOpen])
  React.useEffect(() => {
    if (!bulkEl10Pending || migCpuType !== MIGRATION_CPU_TYPE_DEFAULT) return
    setBulkEl10Pending(false)
    if (bulkEl10Names.length > 0) setMigCpuType(EL10_CPU_TYPE)
  // eslint-disable-next-line react-hooks/exhaustive-deps -- bulkEl10Names is read at that moment only
  }, [bulkEl10Pending, migCpuType])
  const renderCpuLevelNotes = (el10Names: string[]) => {
    const level = cpuModelLevel(migCpuType)
    const slowNodes = clusterCpuLevels?.conn === migTargetConn && level !== null
      ? clusterCpuLevels.nodes.filter(n => n.level !== null && n.level < level).map(n => n.node)
      : []
    const names = el10Names.filter(Boolean).join(', ')
    return (
      <>
        {el10Names.length > 0 && cpuTooLowForEl10(migCpuType) && (
          <Alert severity="warning" sx={{ fontSize: 12 }} data-testid="mig-cpu-el10-too-low">
            {t('inventoryPage.esxiMigration.cpuEl10TooLow', { model: migCpuType, names, target: EL10_CPU_TYPE })}
          </Alert>
        )}
        {el10Names.length > 0 && migCpuType === EL10_CPU_TYPE && (
          <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', px: 0.5 }} data-testid="mig-cpu-el10-preselected">
            {t('inventoryPage.esxiMigration.cpuEl10Preselected', { names, target: EL10_CPU_TYPE })}
          </Typography>
        )}
        {slowNodes.length > 0 && (
          <Alert severity="warning" sx={{ fontSize: 12 }} data-testid="mig-cpu-nodes-too-old">
            {t('inventoryPage.esxiMigration.cpuNodesTooOld', { model: migCpuType, nodes: slowNodes.join(', ') })}
          </Alert>
        )}
      </>
    )
  }

  // CPU type of the created VM (roadmap#24), shared by both dialogs like the
  // qcow2 switch. The Proxmox default keeps the VM movable between nodes with
  // different CPUs; `host` stays offered, with its coupling spelled out.
  const renderCpuTypeSelect = () => (
    <FormControl fullWidth size="small">
      <InputLabel>{t('inventoryPage.esxiMigration.cpuType')}</InputLabel>
      <Select
        value={migCpuType}
        onChange={e => setMigCpuType(e.target.value as MigrationCpuType)}
        label={t('inventoryPage.esxiMigration.cpuType')}
      >
        {MIGRATION_CPU_TYPES.map(model => (
          <MenuItem key={model} value={model}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              <i className="ri-cpu-line" style={{ fontSize: 14, opacity: 0.7 }} />
              <Typography variant="body2" sx={{ fontWeight: 500 }}>{model}</Typography>
              {model === MIGRATION_CPU_TYPE_DEFAULT && (
                <Typography variant="caption" sx={{ opacity: 0.5 }}>({t('inventoryPage.esxiMigration.cpuTypeDefault')})</Typography>
              )}
            </Box>
          </MenuItem>
        ))}
      </Select>
      {migCpuType === 'host' && <FormHelperText>{t('inventoryPage.esxiMigration.cpuTypeHostHint')}</FormHelperText>}
    </FormControl>
  )
  const renderCpuTypeBlock = (el10Names: string[]) => (
    <Stack spacing={1}>
      {renderCpuTypeSelect()}
      {renderCpuLevelNotes(el10Names)}
    </Stack>
  )

  // Single-VM dialog only. A batch held for the operator would need one cutover
  // click per VM and would keep as many VDDK sessions open as VMs, so the hold
  // is deliberately not offered in bulk.
  //
  // Reads as "Automatic cutover", ON by default, because that is what the engine
  // does by default; turning it OFF is what parks the run for the operator. The
  // label always names the active state, never the position.
  const renderAutomaticCutoverSwitch = () => migType === 'warm' && (
    <FormControlLabel
      control={<Switch size="small" checked={!migManualCutover} onChange={(_, v) => setMigManualCutover(!v)} />}
      label={
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
          <Typography variant="body2">{t('inventoryPage.esxiMigration.automaticCutover')}</Typography>
          <MuiTooltip title={t('inventoryPage.esxiMigration.automaticCutoverTooltip')} arrow placement="top" slotProps={tooltipSlotProps}>
            <i className="ri-question-line" style={{ fontSize: 14, opacity: 0.6 }} />
          </MuiTooltip>
        </Box>
      }
    />
  )

  // Guest conversion at cutover (#1000), every warm source (ESXi, vCenter,
  // XCP-ng; single VM or batch). The default the "Cutover now" dialog opens
  // with, and what an automatic cutover applies. On an offline migration from
  // VMware (#1575) the same switch decides whether virt-v2v runs at all.
  const renderConvertGuestSwitch = (hostType: string | undefined, windowsGuest: boolean) => {
    const cold = coldConversionApplies(hostType, migType, windowsGuest)
    if (!cold && !(migType === 'warm' && (hostType === 'vmware' || hostType === 'vcenter' || hostType === 'xcpng'))) return null
    return (
      <FormControlLabel
        control={<Switch size="small" checked={migConvertGuest} onChange={(_, v) => setMigConvertGuest(v)} data-testid="mig-convert-guest" />}
        label={
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
            <Typography variant="body2">{t(cold ? 'inventoryPage.esxiMigration.convertGuestCold' : 'inventoryPage.esxiMigration.convertGuest')}</Typography>
            <MuiTooltip title={t(cold ? 'inventoryPage.esxiMigration.convertGuestColdTooltip' : 'inventoryPage.esxiMigration.convertGuestTooltip')} arrow placement="top" slotProps={tooltipSlotProps}>
              <i className="ri-question-line" style={{ fontSize: 14, opacity: 0.6 }} />
            </MuiTooltip>
          </Box>
        }
      />
    )
  }

  // Same shape as the CPU and memory sliders of the VM hardware tab: a label row
  // carrying the current value, then the slider itself. The explanation lives in
  // the label's tooltip rather than under the control, where it pushed the rest
  // of the dialog down for a sentence read once.
  const DOWNTIME_BUDGET_MARKS = DOWNTIME_BUDGET_PRESETS.map((sec, i) => ({
    value: i,
    label: [30, 300, 1800, 21600, 86400].includes(sec) ? formatDowntimeBudget(sec) : undefined,
  }))

  // Warm with a manual cutover: how often the waiting migration syncs again.
  // Each sync snapshots the source VM, so this is what a waiting wave costs
  // the source platform. The slider opens on the source connection's setting
  // and only a value the operator picked is sent with the migration.
  const renderSyncIntervalField = () => migType === 'warm' && migManualCutover && (
    <Box sx={{ px: 0.5 }} data-testid="warm-sync-interval">
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, mb: 0.5 }}>
        <Typography variant="body2">{t('inventoryPage.esxiMigration.syncInterval')}</Typography>
        <MuiTooltip title={t('inventoryPage.esxiMigration.syncIntervalTooltip')} arrow placement="top" slotProps={tooltipSlotProps}>
          <i className="ri-question-line" style={{ fontSize: 14, opacity: 0.6 }} />
        </MuiTooltip>
        <Typography variant="body2" sx={{ fontWeight: 700, ml: 'auto' }} data-testid="warm-sync-interval-value">
          {formatSyncInterval(SYNC_INTERVAL_STEPS_SEC[syncIntervalIndex])}
        </Typography>
      </Box>
      <SyncIntervalSlider
        valueSec={SYNC_INTERVAL_STEPS_SEC[syncIntervalIndex]}
        onChange={seconds => setMigSyncIntervalSec?.(seconds)}
        label={t('inventoryPage.esxiMigration.syncInterval')}
      />
    </Box>
  )

  const renderDowntimeBudgetField = () => showDowntimeBudget && (
    <Box sx={{ px: 0.5 }} data-testid="warm-downtime-budget">
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, mb: 0.5 }}>
        <Typography variant="body2">{downtimeLabel}</Typography>
        <MuiTooltip title={t(migManualCutover ? 'inventoryPage.esxiMigration.downtimeTargetTooltip' : 'inventoryPage.esxiMigration.downtimeBudgetTooltip')} arrow placement="top" slotProps={tooltipSlotProps}>
          <i className="ri-question-line" style={{ fontSize: 14, opacity: 0.6 }} />
        </MuiTooltip>
        <Typography variant="body2" sx={{ fontWeight: 700, ml: 'auto' }}>
          {formatDowntimeBudget(Number(migDowntimeBudget) || DOWNTIME_BUDGET_DEFAULT_SEC)}
        </Typography>
      </Box>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 2 }}>
        {/* The end marks are centred on their tick, so half of "30 s" and of
            "24 h" hangs past the track. The padding gives them the room. */}
        <Box sx={{ flex: 1, px: 2 }}>
          <Slider
            size="small"
            value={downtimeBudgetIndex(Number(migDowntimeBudget) || DOWNTIME_BUDGET_DEFAULT_SEC)}
            onChange={(_, val) => setMigDowntimeBudget(String(DOWNTIME_BUDGET_PRESETS[Math.round(val as number)]))}
            min={0}
            max={DOWNTIME_BUDGET_PRESETS.length - 1}
            step={1}
            marks={DOWNTIME_BUDGET_MARKS}
            valueLabelDisplay="auto"
            valueLabelFormat={(i: number) => formatDowntimeBudget(DOWNTIME_BUDGET_PRESETS[i])}
            getAriaValueText={(i: number) => formatDowntimeBudget(DOWNTIME_BUDGET_PRESETS[i])}
            aria-label={downtimeLabel}
          />
        </Box>
        {/* The slider walks a curated scale; this is how a value between two of
            its stops gets set, and how one arriving from the API is read back. */}
        <NumericTextField
          size="small"
          value={Number(migDowntimeBudget) || DOWNTIME_BUDGET_DEFAULT_SEC}
          onChange={n => setMigDowntimeBudget(String(n))}
          fallback={DOWNTIME_BUDGET_DEFAULT_SEC}
          min={DOWNTIME_BUDGET_MIN_SEC}
          max={DOWNTIME_BUDGET_MAX_SEC}
          error={downtimeBudgetInvalid}
          label={t('inventoryPage.esxiMigration.downtimeBudgetSeconds')}
          sx={{ width: 110, flexShrink: 0 }}
        />
      </Box>
    </Box>
  )

  // Thick LVM warm targets only (roadmap#45): cap on the pre-copy zeroing, so a
  // LUN shared with production is not saturated for the whole phase. Rendered
  // by both dialogs; a plain text field because an empty value is meaningful.
  // The cluster's cap applies unless the operator overrides it for this run:
  // empty = follow the target connection (even if it changes later), any
  // value (0 = unlimited) = this migration only.
  const zeroRateClusterCap = targetConnection?.data?.warmZeroRateLimitMBps || 0
  const zeroRateOverridden = migZeroRateLimit.trim() !== ''
  const renderZeroRateLimitField = () => showZeroRateLimit && (
    <Box sx={{ px: 0.5 }}>
      <FormControlLabel
        control={
          <Checkbox
            size="small"
            checked={!zeroRateOverridden}
            onChange={e => setMigZeroRateLimit(e.target.checked ? '' : String(zeroRateClusterCap))}
            slotProps={{ input: { 'data-testid': 'warm-zero-rate-use-cluster' } as any }}
          />
        }
        label={
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
            <Typography variant="body2">{t('inventoryPage.esxiMigration.zeroRateUseCluster', { cap: zeroRateGlobalDefault })}</Typography>
            <MuiTooltip title={t('inventoryPage.esxiMigration.zeroRateUseClusterHelp', { cap: zeroRateGlobalDefault })} arrow>
              <Box component="i" className="ri-information-line" data-testid="warm-zero-rate-use-cluster-help" sx={{ fontSize: 16, color: 'text.secondary', cursor: 'help' }} />
            </MuiTooltip>
          </Box>
        }
      />
      {zeroRateOverridden && (
        <ZeroRateSlider
          // A migration may only tighten the cluster's cap (the engine enforces it).
          max={zeroRateClusterCap > 0 ? zeroRateClusterCap : undefined}
          value={Number(migZeroRateLimit) || 0}
          onChange={v => setMigZeroRateLimit(String(v))}
          label={t('settings.warmZeroRateLimitLabel')}
          help={t('inventoryPage.esxiMigration.zeroRateLimitHelp')}
          ariaLabel={t('inventoryPage.esxiMigration.zeroRateLimit')}
          testId="warm-zero-rate-limit"
          valueTestId="warm-zero-rate-value"
        />
      )}
    </Box>
  )

  // Warm only: cap on the copy's read rate, with an optional time window
  // (lib/migration/warm/copy-rate). A batch's cap is shared by its VMs.
  const renderCopyRateFields = (shared: boolean) => migType === 'warm' && (
    <Box data-testid="warm-copy-rate">
      <CopyRateLimitFields value={migCopyRateLimit} onChange={setMigCopyRateLimit} shared={shared} onValidityChange={setCopyRateFieldsValid} />
    </Box>
  )

  // Warm VMware only (roadmap#53): which VMkernel adapter of the source host the
  // NFC copy goes through. Empty keeps the host default (its vSphereBackupNFC
  // adapter, else management).
  const copyVnicLabel = (v: CopyVnic) => `${v.device}  ${v.address}${v.services.length ? `  (${v.services.join(', ')})` : ''}`
  // What the adapter choice means, and the reachability verdict of the node
  // preflight once it is in: explanation read once, so it lives in the tooltip
  // of the label. Only what needs acting on (loading, failure, closed port)
  // stays under the field.
  const copyVmkHelp = (() => {
    if (!showCopyVmk || !copyIfaces) return ''
    const base = copyIfaces.source === 'vcenter'
      ? t('inventoryPage.esxiMigration.copyVmkHelpVcenter', { host: copyIfaces.hostName })
      : t('inventoryPage.esxiMigration.copyVmkHelpEsxi', { host: copyIfaces.hostName })
    const reach = warmPreflightCurrent?.copy?.ok && copyVnic && warmPreflightCurrent.copy.address === copyVnic.address
      ? ` ${t('inventoryPage.esxiMigration.copyVmkReachable', { node: migTargetNode, ports: Object.keys(warmPreflightCurrent.copy.ports).join(', ') })}`
      : ''
    return `${base}${reach}`
  })()
  const renderCopyVmkSelect = () => showCopyVmk && (
    <TextField
      select
      fullWidth
      size="small"
      label={
        <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.75 }}>
          {t('inventoryPage.esxiMigration.copyVmk')}
          {copyVmkHelp && (
            <MuiTooltip title={copyVmkHelp} arrow placement="top" slotProps={tooltipSlotProps}>
              <i className="ri-question-line" aria-label={copyVmkHelp} data-testid="warm-copy-vmk-help" style={{ fontSize: 14, opacity: 0.6, pointerEvents: 'auto', cursor: 'help' }} />
            </MuiTooltip>
          )}
        </Box>
      }
      value={copyIfaces ? migCopyVmk : ''}
      onChange={e => setMigCopyVmk(e.target.value)}
      disabled={!copyIfaces}
      error={!!warmCopyUnreachable || (!!copyIfaceError && !copyIfaces)}
      helperText={(() => {
        if (copyIfacesLoading) return t('inventoryPage.esxiMigration.copyVmkLoading')
        if (!copyIfaces) return t('inventoryPage.esxiMigration.copyVmkFailed', { error: copyIfaceError || '' })
        if (warmCopyUnreachable) return warmCopyUnreachableText(warmCopyUnreachable)
        return undefined
      })()}
      // The empty value shows "Host default: …": keep the label on the border above it.
      slotProps={{ htmlInput: { 'data-testid': 'warm-copy-vmk' }, select: { displayEmpty: true }, inputLabel: { shrink: true } }}
    >
      <MenuItem value="">
        {copyIfaces?.defaultDevice
          ? t('inventoryPage.esxiMigration.copyVmkDefault', { adapter: copyVnicLabel(copyIfaces.vnics.find(v => v.device === copyIfaces.defaultDevice)!) })
          : t('inventoryPage.esxiMigration.copyVmkDefaultUnknown')}
      </MenuItem>
      {(copyIfaces?.vnics || []).filter(v => v.address).map(v => (
        <MenuItem key={v.device} value={v.device}>{copyVnicLabel(v)}</MenuItem>
      ))}
    </TextField>
  )

  // Bulk only (roadmap#53): how many migrations of the batch run at once. Same
  // shape as the NFC concurrency slider; the queued-job poller reads the value
  // from the batch config, so it governs the whole batch, not just the first wave.
  const renderBulkConcurrencyField = () => (
    <Box sx={{ px: 0.5 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, mb: 0.5 }}>
        <Typography variant="body2">{t('inventoryPage.esxiMigration.bulkConcurrency')}</Typography>
        <MuiTooltip title={t('inventoryPage.esxiMigration.bulkConcurrencyTooltip')} arrow placement="top" slotProps={tooltipSlotProps}>
          <i className="ri-question-line" style={{ fontSize: 14, opacity: 0.6 }} />
        </MuiTooltip>
        <Typography variant="body2" sx={{ fontWeight: 700, ml: 'auto' }} data-testid="bulk-concurrency-value">
          {t('inventoryPage.esxiMigration.bulkConcurrencyValue', { count: bulkConcurrency })}
        </Typography>
      </Box>
      <Box sx={{ px: 1 }}>
        <Slider
          size="small"
          value={bulkConcurrency}
          onChange={(_, val) => setMigBulkConcurrency(clampBulkConcurrency(val as number, bulkTargetLimits.cluster))}
          min={BULK_MIG_CONCURRENCY_MIN}
          max={bulkTargetLimits.cluster}
          step={1}
          marks
          valueLabelDisplay="auto"
          aria-label={t('inventoryPage.esxiMigration.bulkConcurrency')}
          data-testid="bulk-concurrency-slider"
        />
      </Box>
      <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block' }} data-testid="bulk-concurrency-limits">
        {t('inventoryPage.esxiMigration.bulkConcurrencyLimits', { perNode: bulkTargetLimits.perNode, cluster: bulkTargetLimits.cluster })}
      </Typography>
    </Box>
  )

  // Cold vCenter only (#807): how many disks download at once over NFC. Each
  // stream is capped by the ESXi host, so this is the lever for a multi-disk
  // VM. Same shape as the downtime budget slider, rendered by both dialogs.
  const renderNfcConcurrencyField = (isVcenter: boolean) => isVcenter && migType !== 'warm' && (
    <Box sx={{ px: 0.5 }}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, mb: 0.5 }}>
        <Typography variant="body2">{t('inventoryPage.esxiMigration.nfcConcurrency')}</Typography>
        <MuiTooltip title={t('inventoryPage.esxiMigration.nfcConcurrencyTooltip')} arrow placement="top" slotProps={tooltipSlotProps}>
          <i className="ri-question-line" style={{ fontSize: 14, opacity: 0.6 }} />
        </MuiTooltip>
        <Typography variant="body2" sx={{ fontWeight: 700, ml: 'auto' }}>
          {t('inventoryPage.esxiMigration.nfcConcurrencyValue', { count: migNfcConcurrency })}
        </Typography>
      </Box>
      <Box sx={{ px: 1 }}>
        <Slider
          size="small"
          value={migNfcConcurrency}
          onChange={(_, val) => setMigNfcConcurrency(Math.round(val as number))}
          min={NFC_CONCURRENCY_MIN}
          max={NFC_CONCURRENCY_MAX}
          step={1}
          marks
          valueLabelDisplay="auto"
          aria-label={t('inventoryPage.esxiMigration.nfcConcurrency')}
        />
      </Box>
    </Box>
  )

  const startVirtioWinDownload = async () => {
    const installNodes = migTargetNode === '__auto__'
      ? migNodeOptions.filter((o: any) => o.connId === migTargetConn && o.status === 'online').map((o: any) => o.node)
      : [migTargetNode]
    if (installNodes.length === 0) return

    // Start background download on all target nodes
    setVirtioWinProgress({ downloading: true, percent: 0, sizeBytes: 0 })
    await Promise.all(installNodes.map((node: string) => fetch('/api/v1/migrations/preflight', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetConnectionId: migTargetConn, targetNode: node, action: 'install-virtio-win' }),
    }))).catch(() => {})

    // Poll progress every 2s (check first node as representative)
    const pollNode = installNodes[0]
    virtioWinPollRef.current = setInterval(async () => {
      try {
        const r = await fetch('/api/v1/migrations/preflight', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ targetConnectionId: migTargetConn, targetNode: pollNode, action: 'check-virtio-win' }),
        })
        const d = await r.json()
        setVirtioWinProgress({ downloading: d.downloading, percent: d.percent || 0, sizeBytes: d.sizeBytes || 0 })
        if (d.done) {
          if (virtioWinPollRef.current) clearInterval(virtioWinPollRef.current)
          virtioWinPollRef.current = null
          setVirtioWinProgress(null)
          // A failed download used to end silently on the same red checklist
          // row (ui#1486): show why, with what to do on a node without direct
          // Internet access.
          const virtioError = d.error ? { output: `=== ${pollNode} ===\nvirtio-win.iso: ${String(d.error)}` } : undefined
          // Re-run preflight to update checklist
          const results = await Promise.all(installNodes.map(async (node: string) => {
            const r2 = await fetch('/api/v1/migrations/preflight', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ targetConnectionId: migTargetConn, targetNode: node }),
            })
            return r2.json()
          }))
          setVcenterPreflight({
            checked: true,
            ok: results.every((r: any) => !(r.errors || []).length),
            installing: false,
            errors: [],
            virtV2vInstalled: results.every((r: any) => !!r.virtV2vInstalled),
            virtioWinInstalled: results.every((r: any) => !!r.virtioWinInstalled),
            nbdkitInstalled: results.every((r: any) => !!r.nbdkitInstalled),
            nbdcopyInstalled: results.every((r: any) => !!r.nbdcopyInstalled),
            guestfsToolsInstalled: results.every((r: any) => !!r.guestfsToolsInstalled),
            ovmfInstalled: results.every((r: any) => !!r.ovmfInstalled),
        ntfsCompressionPluginInstalled: results.every((r: any) => !!r.ntfsCompressionPluginInstalled),
            detectedDisks: [],
            tempStorages: results[0]?.tempStorages || [],
            installError: virtioError,
            virtV2v: mergeVirtV2vSupport(results.map((r: any) => r.virtV2v)),
          })
        }
      } catch {}
    }, 2000)
  }

  // Local snackbar for action feedback. Native alert() calls were leaking
  // through here (backup started, delete VM error, migration failed) — they
  // freeze the page and look like a JS popup, which contradicts the rule
  // that all user-facing modals must be MUI components.
  const [snackbar, setSnackbar] = useState<{ open: boolean; message: string; severity: 'success' | 'error' | 'info' | 'warning' }>({ open: false, message: '', severity: 'info' })
  const showSnackbar = (message: string, severity: 'success' | 'error' | 'info' | 'warning' = 'info') => {
    setSnackbar({ open: true, message, severity })
  }

  // Confirmation gate for the Cancel Migration button. Once the job has copied
  // data (full_copy/delta_sync/awaiting_cutover/cutover/verify), cancelling now
  // keeps the target volumes on storage instead of deleting them, so the operator
  // must be warned before we fire the cancel request. Earlier stages haven't
  // copied anything yet, so those volumes are freed automatically and no
  // confirmation is needed.
  const [cancelMigConfirmOpen, setCancelMigConfirmOpen] = useState(false)
  // Bulk dialog (roadmap#53): the selected VMs list folds away past one page,
  // and both it and the job rows are paged so a batch of dozens stays readable.
  const [bulkSelListOpen, setBulkSelListOpen] = useState<boolean | null>(null)
  const [bulkSelPage, setBulkSelPage] = useState(0)
  const [bulkJobPage, setBulkJobPage] = useState(0)
  // Refusal of the batch launch (the server checks every VM before creating anything).
  const [bulkStartError, setBulkStartError] = useState<string | null>(null)
  // Pause / resume / cancel of the queued jobs, from the follow-up header.
  const [bulkBatchBusy, setBulkBatchBusy] = useState(false)
  const [bulkBatchError, setBulkBatchError] = useState<string | null>(null)
  const [bulkCancelConfirmOpen, setBulkCancelConfirmOpen] = useState(false)
  // Target space of the whole batch (roadmap#53), checked as soon as the
  // node(s), the storage and the VMs are chosen: the server answers what
  // POST /batches will check, so a batch that does not fit cannot start.
  // Blocking problems rest on the disks' exact capacity (read on the source
  // like the engines do); warnings on the list's estimate, for VMs whose exact
  // size could not be read.
  type BulkSpaceProblem = { storage: string; node: string | null; availableBytes: number; requiredBytes: number; error?: string; estimated?: boolean }
  const [bulkSpace, setBulkSpace] = useState<{ status: 'idle' | 'checking' | 'ok' | 'blocked'; problems: BulkSpaceProblem[]; warnings: BulkSpaceProblem[] }>({ status: 'idle', problems: [], warnings: [] })
  // Copy network of a warm VMware batch (roadmap#53): each VM's node must
  // reach the VMkernel adapter of its source host. On Auto the server places
  // the VMs on the nodes that do; a node named explicitly that does not
  // blocks the launch. Same check as POST /batches.
  type BulkCopyProblem = { kind: 'unreachable' | 'noNode'; node?: string; vm?: string; host: string; device: string; address: string; ports?: number[]; error?: string; vcenter?: { host: string; resolved: boolean } }
  const [bulkCopy, setBulkCopy] = useState<{ status: 'idle' | 'checking' | 'done'; assignment: Record<string, string | null>; problems: BulkCopyProblem[]; infos: Array<{ vm: string; nodes: string[]; excluded: string[] }> }>({ status: 'idle', assignment: {}, problems: [], infos: [] })
  const bulkCopyRequest = React.useMemo(() => {
    if (!bulkMigOpen || bulkMigJobs.length > 0 || !bulkMigHostInfo || migType !== 'warm' || !migTargetConn || !migTargetNode) return null
    if (['xcpng', 'hyperv', 'nutanix'].includes(bulkMigHostInfo.hostType)) return null
    const nodes = bulkTargetNodes(migTargetNode, migTargetConn, migNodeOptions as any[])
    const selected = (bulkMigHostInfo.vms || []).filter((vm: any) => bulkMigSelected.has(vm.vmid))
    if (nodes.length === 0 || selected.length === 0) return null
    return {
      sourceConnectionId: bulkMigHostInfo.connectionId, targetConnectionId: migTargetConn, nodes, auto: migTargetNode === '__auto__',
      ...(showCopyVmk && migCopyVmk && { copyVmk: migCopyVmk }),
      vms: selected.map((vm: any) => ({ sourceVmId: vm.vmid, sourceVmName: vm.name || vm.vmid })),
    }
  }, [bulkMigOpen, bulkMigJobs.length, bulkMigHostInfo, migType, migTargetConn, migTargetNode, migNodeOptions, bulkMigSelected, showCopyVmk, migCopyVmk])
  React.useEffect(() => {
    if (!bulkCopyRequest) { setBulkCopy({ status: 'idle', assignment: {}, problems: [], infos: [] }); return }
    let stale = false
    setBulkCopy(prev => ({ ...prev, status: 'checking' }))
    const timer = setTimeout(() => {
      fetch('/api/v1/migrations/batches/copy-check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(bulkCopyRequest) })
        .then(r => r.json())
        .then(d => {
          if (stale) return
          // An answer the dialog cannot read blocks nothing: POST /batches checks again.
          if (!d?.data) { setBulkCopy({ status: 'idle', assignment: {}, problems: [], infos: [] }); return }
          setBulkCopy({ status: 'done', assignment: d.data.assignment || {}, problems: d.data.problems || [], infos: d.data.infos || [] })
        })
        .catch(() => { if (!stale) setBulkCopy({ status: 'idle', assignment: {}, problems: [], infos: [] }) })
    }, 300)
    return () => { stale = true; clearTimeout(timer) }
  }, [bulkCopyRequest])
  // Cold vCenter batch: can each target node reach the address the disks are
  // downloaded from (lib/migration/cold-source-reach)? One test export lease
  // per source host, one probe per node. An answer the dialog cannot read
  // blocks nothing: each job probes the address again before downloading.
  const [bulkColdResult, setBulkColdResult] = useState<{ key: string; reach: ColdBatchReach | null } | null>(null)
  const bulkColdRequest = React.useMemo(() => {
    if (!bulkMigOpen || bulkMigJobs.length > 0 || bulkMigHostInfo?.hostType !== 'vcenter' || migType !== 'cold' || !migTargetConn || !migTargetNode) return null
    const nodes = bulkTargetNodes(migTargetNode, migTargetConn, migNodeOptions as any[])
    const selected = (bulkMigHostInfo.vms || []).filter((vm: any) => bulkMigSelected.has(vm.vmid))
    if (nodes.length === 0 || selected.length === 0) return null
    return {
      sourceConnectionId: bulkMigHostInfo.connectionId, targetConnectionId: migTargetConn, nodes,
      vms: selected.map((vm: any) => ({ sourceVmId: vm.vmid, sourceVmName: vm.name || vm.vmid })),
    }
  }, [bulkMigOpen, bulkMigJobs.length, bulkMigHostInfo, migType, migTargetConn, migTargetNode, migNodeOptions, bulkMigSelected])
  const bulkColdKey = bulkColdRequest ? JSON.stringify(bulkColdRequest) : null
  React.useEffect(() => {
    if (!bulkColdKey) return
    let stale = false
    const timer = setTimeout(() => {
      fetch('/api/v1/migrations/batches/cold-source-check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: bulkColdKey })
        .then(r => r.json())
        .then(d => {
          if (stale) return
          const reach = d?.data ? { problems: d.data.problems || [], unchecked: d.data.unchecked || [], errors: d.data.errors || [], lowSpace: d.data.lowSpace || [], spaceUnknown: d.data.spaceUnknown || [] } : null
          setBulkColdResult({ key: bulkColdKey, reach })
        })
        .catch(() => { if (!stale) setBulkColdResult({ key: bulkColdKey, reach: null }) })
    }, 300)
    return () => { stale = true; clearTimeout(timer) }
  }, [bulkColdKey])
  const bulkColdReach = bulkColdState(bulkColdKey, bulkColdResult)
  const bulkLowSpace = bulkColdReach.status === 'done' && !bulkColdSkipsV2v ? bulkColdReach.reach.lowSpace : []
  const bulkSpaceUnknown = bulkColdReach.status === 'done' && !bulkColdSkipsV2v ? bulkColdReach.reach.spaceUnknown : []
  // Node of each selected VM: the copy-network placement on Auto once known,
  // else the round-robin. Shared by the launch, the space check and the projection.
  const bulkNodeOf = React.useCallback((vmid: string, idx: number, nodes: string[]) => {
    const placed = bulkCopyRequest?.auto && bulkCopy.status === 'done' ? bulkCopy.assignment[vmid] : undefined
    return placed ?? nodes[idx % nodes.length]
  }, [bulkCopyRequest, bulkCopy])
  // Warm runtime of the nodes the batch lands on (roadmap#174): the single VM
  // dialog's warm-check, once per node, so an unprepared node blocks the launch
  // and offers "Prepare this node" instead of failing every job at planning.
  const bulkWarmNodes = React.useMemo(() => {
    if (!bulkMigOpen || bulkMigJobs.length > 0 || !bulkMigHostInfo || !bulkWarmAllowed || migType !== 'warm' || !migTargetConn || !migTargetNode) return []
    const nodes = bulkTargetNodes(migTargetNode, migTargetConn, migNodeOptions as any[])
    const selected = (bulkMigHostInfo.vms || []).filter((vm: any) => bulkMigSelected.has(vm.vmid))
    if (nodes.length === 0 || selected.length === 0) return []
    return [...new Set<string>(selected.map((vm: any, idx: number) => bulkNodeOf(vm.vmid, idx, nodes)))].sort((a, b) => a.localeCompare(b))
  }, [bulkMigOpen, bulkMigJobs.length, bulkMigHostInfo, bulkWarmAllowed, migType, migTargetConn, migTargetNode, migNodeOptions, bulkMigSelected, bulkNodeOf])
  // Guest families of the selected VMs per node, for the conversion check of the
  // batch: a node that cannot convert them holds the launch while the
  // conversion is switched on (same rule as the single VM dialog).
  const bulkGuestsByNode = React.useMemo(() => {
    const out: Record<string, { linux: boolean; windows: boolean }> = {}
    if (bulkWarmNodes.length === 0 || !bulkMigHostInfo) return out
    const nodes = bulkTargetNodes(migTargetNode, migTargetConn, migNodeOptions as any[])
    const selected = (bulkMigHostInfo.vms || []).filter((vm: any) => bulkMigSelected.has(vm.vmid))
    selected.forEach((vm: any, idx: number) => {
      const node = bulkNodeOf(vm.vmid, idx, nodes)
      const win = /windows/i.test(String(vm.guest_OS || vm.guestOS || ''))
      const cur = out[node] || { linux: false, windows: false }
      out[node] = { linux: cur.linux || !win, windows: cur.windows || win }
    })
    return out
  }, [bulkWarmNodes, bulkMigHostInfo, migTargetNode, migTargetConn, migNodeOptions, bulkMigSelected, bulkNodeOf])
  const bulkWarm = useBulkWarmReadiness({
    sourceConnectionId: bulkMigHostInfo?.connectionId ?? '',
    targetConnectionId: migTargetConn,
    nodes: bulkWarmNodes,
    kind: bulkMigHostInfo?.hostType === 'xcpng' ? 'nbd' : 'vddk',
    conversion: { enabled: migConvertGuest, guestsByNode: bulkGuestsByNode },
  })
  const bulkSpaceVms = React.useMemo(() => {
    if (!bulkMigOpen || bulkMigJobs.length > 0 || !bulkMigHostInfo || !migTargetConn || !migTargetNode || !migTargetStorage) return null
    const nodes = bulkTargetNodes(migTargetNode, migTargetConn, migNodeOptions as any[])
    if (nodes.length === 0) return null
    const selected = (bulkMigHostInfo.vms || []).filter((vm: any) => bulkMigSelected.has(vm.vmid))
    if (selected.length === 0) return null
    return selected.map((vm: any, idx: number) => ({ sourceVmId: vm.vmid, targetNode: bulkNodeOf(vm.vmid, idx, nodes), diskBytes: bulkVmDiskBytes(vm) }))
  }, [bulkMigOpen, bulkMigJobs.length, bulkMigHostInfo, migTargetConn, migTargetNode, migTargetStorage, migNodeOptions, bulkMigSelected, bulkNodeOf])
  // Load of each target node once the batch has landed (roadmap#53 part B),
  // with the round-robin of the launch, from the load the node list reported.
  const bulkProjection = React.useMemo(() => {
    if (!bulkMigOpen || bulkMigJobs.length > 0 || !bulkMigHostInfo || !migTargetConn || !migTargetNode) return []
    const nodes = bulkTargetNodes(migTargetNode, migTargetConn, migNodeOptions as any[])
    const selected = (bulkMigHostInfo.vms || []).filter((vm: any) => bulkMigSelected.has(vm.vmid))
    if (nodes.length === 0 || selected.length === 0) return []
    return bulkLoadProjection(selected, nodes, (migNodeOptions as any[]).filter(o => o.connId === migTargetConn), (vm: any, i) => bulkNodeOf(vm.vmid, i, nodes))
  }, [bulkMigOpen, bulkMigJobs.length, bulkMigHostInfo, migTargetConn, migTargetNode, migNodeOptions, bulkMigSelected, bulkNodeOf])
  const migTargetNodeStatus = React.useMemo(() => {
    const out: Record<string, string | undefined> = {}
    for (const o of migNodeOptions as any[]) if (o.connId === migTargetConn) out[o.node] = o.status
    return out
  }, [migNodeOptions, migTargetConn])
  // The jobs of the follow-up as its throughput chart and node cards read
  // them: a new array only when a poll brings new rows, one sample per poll.
  const bulkLiveJobs = React.useMemo<LiveJob[]>(() => bulkMigJobs.map(j => ({ id: j.jobId, name: j.name, status: j.status, bytesTransferred: j.bytesTransferred, transferSpeed: j.transferSpeed, targetNode: j.targetNode })), [bulkMigJobs])
  const singleLiveJobs = React.useMemo<LiveJob[]>(() => (migJob
    ? [{ id: String(migJob.id || migJobId || ''), name: esxiMigrateVm?.name || String(migJob.sourceVmName || migJob.sourceVmId || ''), status: migJob.status, bytesTransferred: migJob.bytesTransferred, transferSpeed: migJob.transferSpeed, targetNode: migJob.targetNode }]
    : []
  ), [migJob, migJobId, esxiMigrateVm?.name])
  React.useEffect(() => {
    if (!bulkSpaceVms) { setBulkSpace({ status: 'idle', problems: [], warnings: [] }); return }
    let stale = false
    setBulkSpace(prev => ({ ...prev, status: 'checking' }))
    const timer = setTimeout(() => {
      fetch('/api/v1/migrations/batches/space-check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourceConnectionId: bulkMigHostInfo?.connectionId, targetConnectionId: migTargetConn, targetStorage: migTargetStorage, vms: bulkSpaceVms }),
      })
        .then(r => r.json())
        .then(d => {
          if (stale) return
          // An answer the dialog cannot read blocks nothing: the server checks again at launch.
          if (!d?.data) { setBulkSpace({ status: 'idle', problems: [], warnings: [] }); return }
          setBulkSpace({ status: d.data.ok ? 'ok' : 'blocked', problems: d.data.problems || [], warnings: d.data.warnings || [] })
        })
        .catch(() => { if (!stale) setBulkSpace({ status: 'idle', problems: [], warnings: [] }) })
    }, 300)
    return () => { stale = true; clearTimeout(timer) }
  }, [bulkSpaceVms, migTargetStorage, migTargetConn, bulkMigHostInfo?.connectionId])
  React.useEffect(() => {
    if (!bulkMigOpen) return
    setBulkSelListOpen(null)
    setBulkSelPage(0)
    setBulkJobPage(0)
    setBulkStartError(null)
    setBulkBatchError(null)
  }, [bulkMigOpen])
  // Group cutover of the batch: the VMs waiting for their cutover, read from
  // the rows the dialog already polls.
  const [bulkCutoverOpen, setBulkCutoverOpen] = useState(false)
  const bulkAwaitingCutover = React.useMemo(() => bulkJobsAwaitingCutover(bulkMigJobs), [bulkMigJobs])
  const [bulkSyncIntervalOpen, setBulkSyncIntervalOpen] = useState(false)
  const bulkWithSyncInterval = React.useMemo(() => bulkJobsWithSyncInterval(bulkMigJobs), [bulkMigJobs])
  const refreshBulkBatch = async () => {
    if (!bulkMigBatch) return
    const snap = await fetchBulkBatch(bulkMigBatch.id)
    if (snap) {
      setBulkMigBatch(bulkBatchFromPayload(snap))
      setBulkMigJobs(bulkRowsFromBatch(snap.jobs))
    }
  }
  const runBulkBatchAction = async (action: 'pause' | 'resume' | 'cancel-queued') => {
    if (!bulkMigBatch) return
    const batchId = bulkMigBatch.id
    setBulkBatchBusy(true)
    setBulkBatchError(null)
    try {
      const res = await fetch(`/api/v1/migrations/batches/${encodeURIComponent(batchId)}/${action}`, { method: 'POST' })
      const d = await res.json().catch(() => ({}))
      if (!res.ok) setBulkBatchError(d.error || `HTTP ${res.status}`)
      // Read back even after a refusal: a 409 means the batch moved on (another
      // tab, the scheduler), and the header must show where it is now.
      const snap = await fetchBulkBatch(batchId)
      if (snap) {
        setBulkMigBatch(bulkBatchFromPayload(snap))
        setBulkMigJobs(bulkRowsFromBatch(snap.jobs))
      }
    } catch (e: any) {
      setBulkBatchError(e?.message || String(e))
    } finally {
      setBulkBatchBusy(false)
    }
  }
  const cancelMigrationJob = async (removeTarget = false) => {
    const res = await fetch(`/api/v1/migrations/${migJobId}/cancel`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ removeTarget }),
    })
    const d = await res.json().catch(() => ({}))
    if (d.data) setMigJob(d.data)
  }

  // Two-step VMware dialog (#317): "Review" seeds the hardware fields and the
  // NIC rows from the source VM and opens the review step; "Start" posts the
  // job. The review state is seeded again when the source answer lands after
  // the step was opened (slow vCenter), as long as nothing was typed yet.
  const enterReview = () => {
    setMigHardware(initialHardwareState(sourceVmDetail))
    setMigDisks(initialDiskState(sourceVmDetail, migTargetStorage))
    setMigNics(initialNicState(sourceVmDetail, migNetworkBridge, canEditVlan ? migVlanTag : ''))
    setMigStep('review')
  }
  React.useEffect(() => {
    if (migStep !== 'review' || !sourceVmDetail) return
    if (migHardware.cores === '' && migHardware.sockets === '' && migHardware.memoryMB === '') setMigHardware(initialHardwareState(sourceVmDetail))
    if (migDisks.length === 0 && sourceVmDetail.disks.length > 0) setMigDisks(initialDiskState(sourceVmDetail, migTargetStorage))
    if (migNics.length === 0 && sourceVmDetail.nics.length > 0) setMigNics(initialNicState(sourceVmDetail, migNetworkBridge, canEditVlan ? migVlanTag : ''))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [migStep, sourceVmDetail])
  const launchMigration = async () => {
    // Secure Boot keys of a UEFI target (#1000): only the departure from the default travels.
    const keysOff = sourceVmDetail?.firmware === 'efi' && !migEfiPreEnrolledKeys
    const builtHardware = buildHardwarePayload(migHardware, sourceVmDetail)
    const reviewHardware = keysOff ? { ...builtHardware, efiPreEnrolledKeys: false } : builtHardware
    // The Bus column only exists for a warm run from VMware, the engine that applies it.
    const reviewDisks = buildDisksPayload(migDisks, { withBus: migType === 'warm' && isVmwareSource })
    const reviewNics = buildNicsPayload(migNics, canEditVlan)
    const diskOptions = buildDiskOptionsPayload(migDiskProfile)
    if (!esxiMigrateVm) return
    setMigStarting(true)
    try {
      const res = await fetch('/api/v1/migrations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceConnectionId: esxiMigrateVm.connId,
          sourceVmId: esxiMigrateVm.vmid,
          sourceVmName: esxiMigrateVm.name,
          targetConnectionId: migTargetConn,
          targetNode: migTargetNode,
          targetStorage: migTargetStorage,
          ...(migTargetVmid && /^\d+$/.test(migTargetVmid.trim()) && {
            targetVmid: Number(migTargetVmid.trim()),
          }),
          networkBridge: migNetworkBridge,
          // 802.1Q VLAN tag (1-4094). Empty input means untagged
          // access port — omit from the payload so the server-side
          // schema treats it as undefined rather than Number.NaN.
          ...(canEditVlan && migVlanTag !== '' && Number(migVlanTag) >= 1 && Number(migVlanTag) <= 4094 && {
            vlanTag: Number(migVlanTag),
          }),
          // vCenter supports cold + warm via the v2v pipeline.
          // Hyper-V / Nutanix are still cold only.
          migrationType: requestedMigrationType(esxiMigrateVm.hostType, migType),
          transferMode: (esxiMigrateVm.hostType === 'vcenter' || esxiMigrateVm.hostType === 'hyperv' || esxiMigrateVm.hostType === 'nutanix') ? 'v2v' : migTransferMode,
          startAfterMigration: migStartAfter,
          // Gated on the storage type so a toggle left on while an
          // LVM storage was selected never leaks into a run against
          // a storage the option is hidden for.
          convertDisksToQcow2: migConvertToQcow2 && migTargetIsThickLvm,
          // CPU type of the created VM (roadmap#24).
          cpuType: migCpuType,
          // Review-step overrides (#317), VMware sources only: hardware values
          // that differ from the source, one target storage per source disk
          // (or its exclusion), and one target bridge per source NIC.
          ...(isVmwareSource && migStep === 'review' && reviewHardware && { hardware: reviewHardware }),
          ...(isVmwareSource && migStep === 'review' && reviewDisks && { disks: reviewDisks }),
          ...(isVmwareSource && migStep === 'review' && reviewNics && { nics: reviewNics }),
          // Disk profile (ui#1331), every source: only departures from the defaults travel.
          ...(diskOptions && { diskOptions }),
          // Warm only: the switch is hidden everywhere else, so the payload
          // is gated on the type too rather than trusting the UI state.
          ...warmCutoverPayload({ migType, manualCutover: migManualCutover, downtimeBudget: migDowntimeBudget, syncIntervalSec: migSyncIntervalSec, defaultSyncIntervalSec: sourceDefaultSyncIntervalSec }),
          // Guest conversion default (#1000), warm VMware only like the switch,
          // and whether virt-v2v runs on an offline migration from VMware (#1575).
          ...(migType === 'warm' && (isVmwareSource || esxiMigrateVm?.hostType === 'xcpng') && { convertGuest: migConvertGuest }),
          ...(coldConversionApplies(esxiMigrateVm?.hostType, migType, migWindowsGuest) && { convertGuest: migConvertGuest }),
          // Thick zeroing cap (roadmap#45); empty keeps the global default.
          ...(showZeroRateLimit && migZeroRateLimit.trim() !== '' && {
            zeroRateLimitMBps: Number(migZeroRateLimit.trim()),
          }),
          // VMkernel adapter of the copy (roadmap#53); empty keeps the host default.
          ...(showCopyVmk && migCopyVmk && copyVnic && { copyVmk: migCopyVmk }),
          // Copy rate cap of this migration, warm only.
          ...copyRatePayload(migType, migCopyRateLimit),
          // Forward tempStorage for every source type — v2v uses it as virt-v2v's -os,
          // direct-ESXi uses it as the base path for SSHFS mount + VMDK dumps + clones.
          ...(migTempStorage !== '/tmp' && {
            tempStorage: migTempStorage,
          }),
          // virt-v2v root filesystem override (#738); omitted when empty.
          ...(migV2vRoot.trim() && { v2vRoot: migV2vRoot.trim() }),
          // Parallel NFC downloads (#807): cold vCenter only, gated like the slider.
          ...(esxiMigrateVm.hostType === 'vcenter' && migType !== 'warm' && { nfcConcurrency: migNfcConcurrency }),
          ...(esxiMigrateVm.hostType === 'hyperv' && migDiskPaths.trim() && {
            diskPaths: migDiskPaths.trim().split('\n').map((p: string) => p.trim()).filter(Boolean),
          }),
          // vCenter inventory path resolved server-side via SOAP and threaded
          // down through esxiMigrateVm. Required by libvirt's vpx driver to
          // locate the VM in the vCenter inventory hierarchy.
          // We deliberately DO NOT gate on hostType==='vcenter' here: the
          // backend route decides whether to invoke the v2v pipeline based on
          // the connection's subType (DB-side), and the frontend hostType has
          // historically only been set to 'vmware' for both ESXi and vCenter.
          // Sending these fields unconditionally is harmless for ESXi (where
          // they're always undefined and the spreads no-op) and unblocks
          // vCenter regardless of how the host derived hostType.
          ...((esxiMigrateVm as any).vcenterDatacenter && {
            vcenterDatacenter: (esxiMigrateVm as any).vcenterDatacenter,
          }),
          ...((esxiMigrateVm as any).vcenterCluster && {
            vcenterCluster: (esxiMigrateVm as any).vcenterCluster,
          }),
          ...((esxiMigrateVm as any).vcenterHost && {
            vcenterHost: (esxiMigrateVm as any).vcenterHost,
          }),
        }),
      })
      const d = await res.json()
      if (d.data?.jobId) {
        const jobId = d.data.jobId
        setMigJobId(jobId)
        // Add task to ProxCenter TasksBar
        const taskId = `migration-${jobId}`
        const vmLabel = esxiMigrateVm.name || esxiMigrateVm.vmid
        const sourceType = esxiMigrateVm.hostType === 'xcpng' ? 'XCP-ng' : esxiMigrateVm.hostType === 'vcenter' ? 'vCenter' : esxiMigrateVm.hostType === 'hyperv' ? 'Hyper-V' : esxiMigrateVm.hostType === 'nutanix' ? 'Nutanix' : 'ESXi'
        addPCTask({
          id: taskId,
          type: 'generic',
          label: `${t('inventoryPage.esxiMigration.migrating')} ${vmLabel} (${sourceType} → Proxmox)`,
          detail: t('inventoryPage.esxiMigration.preflight'),
          progress: 0,
          status: 'running',
          createdAt: Date.now(),
        })
        // Register restore callback to reopen dialog
        const savedVm = { ...esxiMigrateVm }
        registerOnRestore(taskId, () => {
          setEsxiMigrateVm({ ...savedVm, restoreJobId: jobId })
          setMigJobId(jobId)
        })
      } else {
        throw new Error(d.error || 'Failed to start migration')
      }
    } catch (e: any) {
      showSnackbar(e.message || 'Migration failed to start', 'error')
    } finally {
      setMigStarting(false)
    }
  }

  return (
    <>
      {/* Node Reboot/Shutdown confirmation dialog */}
      {(() => {
        const resolvedConnId = nodeActionConnId
        const resolvedNode = nodeActionNode
        const runningVmsOnNode = allVms.filter(vm =>
          vm.connId === resolvedConnId && vm.node === resolvedNode && vm.status === 'running' && !vm.template
        )
        const otherOnlineNodes = hosts.filter(h =>
          h.connId === resolvedConnId && h.node !== resolvedNode
        )
        const isClusterNode = otherOnlineNodes.length > 0
        return (
                <Dialog
                  open={nodeActionDialog !== null}
                  onClose={() => { if (!nodeActionBusy) { setNodeActionDialog(null); setNodeActionStep(null); setNodeActionMigrateTarget(''); setNodeActionFailedVms([]); setNodeActionShutdownFailed(false); setNodeActionShutdownLocal(false); setNodeActionDrain(null); setNodeActionPlacement('auto') } }}
                  maxWidth="sm"
                  fullWidth
                >
                  <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
                    <Box sx={{
                      width: 40, height: 40, borderRadius: 2,
                      bgcolor: nodeActionDialog?.action === 'reboot' ? 'rgba(245,158,11,0.12)' : 'rgba(198,40,40,0.12)',
                      display: 'flex', alignItems: 'center', justifyContent: 'center'
                    }}>
                      <i
                        className={nodeActionDialog?.action === 'reboot' ? 'ri-restart-line' : 'ri-shut-down-line'}
                        style={{ fontSize: 22, color: nodeActionDialog?.action === 'reboot' ? '#f59e0b' : '#c62828' }}
                      />
                    </Box>
                    {nodeActionDialog?.action === 'reboot' ? t('inventory.nodeReboot') : t('inventory.nodeShutdown')}
                  </DialogTitle>
                  <DialogContent sx={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <DialogContentText>
                      <strong>{nodeActionDialog?.nodeName}</strong>{': '}
                      {nodeActionDialog?.action === 'reboot'
                        ? t('inventory.confirmNodeReboot')
                        : t('inventory.confirmNodeShutdown')}
                    </DialogContentText>
  
                    {/* Running VMs info */}
                    {runningVmsOnNode.length > 0 ? (() => {
                      const sharedVms = isClusterNode ? runningVmsOnNode.filter(vm => !nodeActionLocalVms.has(`${vm.connId}:${vm.vmid}`)) : []
                      const localVms = isClusterNode ? runningVmsOnNode.filter(vm => nodeActionLocalVms.has(`${vm.connId}:${vm.vmid}`)) : runningVmsOnNode

                      return (<>
                      {/* Loading storage check */}
                      {nodeActionStorageLoading && isClusterNode && (
                        <Alert severity="info" icon={<CircularProgress size={18} />}>
                          <Typography variant="body2">{t('inventory.nodeActionAnalyzingStorage')}</Typography>
                        </Alert>
                      )}

                      {/* Shared storage VMs — will be auto-migrated */}
                      {!nodeActionStorageLoading && isClusterNode && sharedVms.length > 0 && (
                        <Alert severity="success" icon={<i className="ri-upload-2-line" style={{ fontSize: 20 }} />}>
                          <Typography variant="body2" sx={{ fontWeight: 600 }}>
                            {t('inventory.nodeActionSharedVms', { count: sharedVms.length })}
                          </Typography>
                          <NodeActionGuestList vms={sharedVms} />
                        </Alert>
                      )}

                      {/* #926: preflight for changes waiting for a restart */}
                      {!nodeActionStorageLoading && isClusterNode && sharedVms.length > 0 && nodeActionFailedVms.length === 0 && (
                        <PendingChangesWarning guests={sharedVms} />
                      )}

                      {/* Local storage VMs — cannot be migrated */}
                      {!nodeActionStorageLoading && localVms.length > 0 && (
                        <Alert severity={isClusterNode ? 'warning' : 'info'} icon={<i className={isClusterNode ? 'ri-hard-drive-2-line' : 'ri-computer-line'} style={{ fontSize: 20 }} />}>
                          <Typography variant="body2" sx={{ fontWeight: 600 }}>
                            {isClusterNode
                              ? t('inventory.nodeActionLocalVms', { count: localVms.length })
                              : t('inventory.nodeActionRunningVms', { count: localVms.length })}
                          </Typography>
                          <Typography variant="body2" sx={{ mt: 0.5, opacity: 0.85 }}>
                            {isClusterNode
                              ? t('inventory.nodeActionLocalVmsDesc')
                              : t('inventory.nodeActionStandaloneShutdownDesc')}
                          </Typography>
                          <NodeActionGuestList vms={localVms} />
                          {isClusterNode && (
                            <Box
                              onClick={() => !nodeActionBusy && setNodeActionShutdownLocal(!nodeActionShutdownLocal)}
                              sx={{ mt: 1.5, display: 'flex', alignItems: 'center', gap: 1, cursor: nodeActionBusy ? 'default' : 'pointer' }}
                            >
                              <Checkbox size="small" checked={nodeActionShutdownLocal} disabled={nodeActionBusy} sx={{ p: 0 }} />
                              <Typography variant="body2">{t('inventory.nodeActionShutdownLocalOption')}</Typography>
                            </Box>
                          )}
                        </Alert>
                      )}

                      {/* Placement of the evacuated guests (#248): the engine spreads
                          them, or one target when the operator insists on it. */}
                      {!nodeActionStorageLoading && isClusterNode && sharedVms.length > 0 && (
                        <>
                          <Alert severity="info" icon={<i className="ri-logout-box-r-line" style={{ fontSize: 20 }} />}>
                            <Typography variant="body2">{t('inventory.nodeActionDrainDesc')}</Typography>
                          </Alert>
                          <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2}>
                            <FormControl fullWidth size="small">
                              <InputLabel>{t('hostDrain.placement')}</InputLabel>
                              <Select
                                value={nodeActionPlacement}
                                label={t('hostDrain.placement')}
                                onChange={(e) => { setNodeActionPlacement(e.target.value as 'auto' | 'manual'); if (e.target.value === 'auto') setNodeActionMigrateTarget('') }}
                                disabled={nodeActionBusy}
                                inputProps={{ 'aria-label': t('hostDrain.placement') }}
                              >
                                <MenuItem value="auto">{t('hostDrain.placementAuto')}</MenuItem>
                                <MenuItem value="manual">{t('hostDrain.placementManual')}</MenuItem>
                              </Select>
                            </FormControl>
                            {nodeActionPlacement === 'manual' && (
                              <FormControl fullWidth size="small">
                                <InputLabel>{t('inventory.nodeActionMigrateTarget')}</InputLabel>
                                <Select
                                  value={nodeActionMigrateTarget}
                                  label={t('inventory.nodeActionMigrateTarget')}
                                  onChange={(e) => setNodeActionMigrateTarget(e.target.value)}
                                  disabled={nodeActionBusy}
                                >
                                  {otherOnlineNodes.map(h => (
                                    <MenuItem key={h.node} value={h.node}>
                                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                                        <Box sx={{ position: 'relative', display: 'inline-flex', alignItems: 'center', width: 14, height: 14, flexShrink: 0 }}>
                                          <img src={theme.palette.mode === 'dark' ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" style={{ width: 14, height: 14, opacity: 0.8 }} />
                                          <Box sx={{ position: 'absolute', bottom: -2, right: -2, width: 7, height: 7, borderRadius: '50%', bgcolor: 'success.main', border: '1.5px solid', borderColor: 'background.paper' }} />
                                        </Box>
                                        {h.node}
                                      </Box>
                                    </MenuItem>
                                  ))}
                                </Select>
                              </FormControl>
                            )}
                          </Stack>
                        </>
                      )}

                      {/* Failed VMs after migration attempt */}
                      {nodeActionFailedVms.length > 0 && (
                        <Alert severity="error" icon={<i className="ri-error-warning-line" style={{ fontSize: 20 }} />} data-testid="node-action-remaining">
                          <Typography variant="body2" sx={{ fontWeight: 600 }}>
                            {t('inventory.nodeActionDrainPartial', { count: nodeActionFailedVms.length })}
                          </Typography>
                          <Typography variant="body2" sx={{ mt: 0.5, opacity: 0.85 }}>
                            {t('inventory.nodeActionDrainPartialDesc', { action: nodeActionDialog?.action ?? '' })}
                          </Typography>
                          <NodeActionGuestList vms={nodeActionFailedVms.map(vm => ({ ...vm, status: 'running' }))} limit={nodeActionFailedVms.length} />
                          <Box
                            onClick={() => !nodeActionBusy && setNodeActionShutdownFailed(!nodeActionShutdownFailed)}
                              sx={{ mt: 1.5, display: 'flex', alignItems: 'center', gap: 1, cursor: nodeActionBusy ? 'default' : 'pointer' }}
                            >
                              <Checkbox size="small" checked={nodeActionShutdownFailed} disabled={nodeActionBusy} sx={{ p: 0 }} slotProps={{ input: { 'aria-label': t('inventory.nodeActionForceOption', { action: nodeActionDialog?.action ?? '' }) } }} />
                              <Typography variant="body2">{t('inventory.nodeActionForceOption', { action: nodeActionDialog?.action ?? '' })}</Typography>
                            </Box>
                          </Alert>
                        )}

                      {/* Guests that stay on the node are stopped by PVE, ProxCenter's own included */}
                      {!nodeActionStorageLoading && (localVms.length > 0 || nodeActionFailedVms.length > 0) && (
                        <Alert severity="warning" icon={<i className="ri-alert-line" style={{ fontSize: 20 }} />}>
                          <Typography variant="body2">{t('inventory.nodeActionSelfHostedWarning')}</Typography>
                        </Alert>
                      )}
                    </>)
                    })() : (
                      <Alert severity="success" icon={<i className="ri-checkbox-circle-line" style={{ fontSize: 20 }} />}>
                        <Typography variant="body2">{t('inventory.nodeActionNoRunningVms')}</Typography>
                      </Alert>
                    )}
  
                    {/* Maintenance mode info */}
                    {isClusterNode && (
                      <Alert severity="info" icon={<i className="ri-tools-line" style={{ fontSize: 20 }} />} sx={{ mt: 0 }}>
                        <Typography variant="body2">{t('inventory.nodeActionMaintenanceAuto')}</Typography>
                      </Alert>
                    )}
                    {isClusterNode && <CephNooutOption state={nodeActionNoout} disabled={nodeActionBusy} />}
  
                    {/* Progress steps */}
                    {nodeActionStep && (
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 0.5 }}>
                        <CircularProgress size={18} />
                        <Typography variant="body2" sx={{ fontStyle: 'italic' }}>{nodeActionStep}</Typography>
                      </Box>
                    )}
                  </DialogContent>
                  <DialogActions>
                    <Button
                      onClick={() => { setNodeActionDialog(null); setNodeActionStep(null); setNodeActionMigrateTarget(''); setNodeActionFailedVms([]); setNodeActionShutdownFailed(false) }}
                      color="inherit"
                      disabled={nodeActionBusy}
                    >
                      {t('common.cancel')}
                    </Button>
                    <Button
                      variant="contained"
                      color={nodeActionDialog?.action === 'reboot' ? 'warning' : 'error'}
                      disabled={(() => {
                        if (nodeActionBusy || nodeActionStorageLoading) return true
                        if (nodeActionFailedVms.length > 0 && !nodeActionShutdownFailed) return true
                        if (isClusterNode && nodeActionNoout.blocked) return true
                        if (isClusterNode && runningVmsOnNode.length > 0) {
                          const hasShared = runningVmsOnNode.length > nodeActionLocalVms.size
                          const hasLocal = nodeActionLocalVms.size > 0
                          if (hasShared && nodeActionPlacement === 'manual' && !nodeActionMigrateTarget) return true
                          if (hasLocal && !nodeActionShutdownLocal) return true
                        }
                        return false
                      })()}
                      startIcon={nodeActionBusy ? <CircularProgress size={16} /> : undefined}
                      onClick={async () => {
                        if (!nodeActionDialog || !resolvedConnId || !resolvedNode) return
                        setNodeActionBusy(true)
                        const connId = resolvedConnId
                        const node = resolvedNode
  
                        try {
                          // Step 0 (ui#1164): the per-host Ceph noout the operator asked
                          // for, before anything moves; a refusal stops the action here.
                          if (isClusterNode && nodeActionNoout.active) {
                            setNodeActionStep(t('cephNoout.settingStep'))
                            await nodeActionNoout.setFlag()
                          }

                          // Step 1 (#248): drain the node through the orchestrator. Each
                          // guest is placed by the engine, the node enters HA maintenance
                          // (cluster), and the action only follows a complete drain. A
                          // partial one stops here with the guests still on the node; the
                          // operator has to force explicitly. Guests on local storage are
                          // refused by the drain and listed the same way.
                          let maintenanceDone = false
                          if (runningVmsOnNode.length > 0 && isClusterNode) {
                            const sharedVms = runningVmsOnNode.filter(vm => !nodeActionLocalVms.has(`${vm.connId}:${vm.vmid}`))
                            if (sharedVms.length > 0 && nodeActionFailedVms.length === 0) {
                              setNodeActionStep(t('inventory.nodeActionDrainStep', { done: 0, total: sharedVms.length }))
                              const config = nodeActionDrainConfig({ cluster: true, targetNode: nodeActionPlacement === 'manual' ? nodeActionMigrateTarget : '' })
                              const startRes = await fetch('/api/v1/orchestrator/host-drains', {
                                method: 'POST', headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ connection_id: connId, node, config }),
                              })
                              const startJson = await startRes.json().catch(() => ({}))
                              if (!startRes.ok) {
                                // Nothing moved and the node is not in maintenance:
                                // the flag set in step 0 must not outlive the action.
                                await nodeActionNoout.rollback()
                                throw new Error(t('inventory.nodeActionDrainFailed', { error: startJson?.error || `HTTP ${startRes.status}` }))
                              }
                              let drain: NodeActionDrain = startJson?.data ?? startJson
                              setNodeActionDrain(drain)
                              while (!isNodeActionDrainOver(drain.status)) {
                                await new Promise(r => setTimeout(r, 3000))
                                const res = await fetch(`/api/v1/orchestrator/host-drains/${encodeURIComponent(drain.id)}`)
                                const json = await res.json().catch(() => ({}))
                                if (res.ok) {
                                  drain = json?.data ?? json
                                  setNodeActionDrain(drain)
                                  setNodeActionStep(t('inventory.nodeActionDrainStep', nodeActionDrainProgress(drain)))
                                }
                              }
                              maintenanceDone = !!drain.maintenance_enabled
                              if (drain.status !== 'completed') {
                                const remaining = nodeActionDrainRemaining(drain)
                                setNodeActionFailedVms(remaining.map(g => ({
                                  vmid: String(g.vmid), name: g.name || `VM ${g.vmid}`, connId, type: g.type || 'qemu', node,
                                  error: nodeActionDrainReason(g), upid: g.task_id || null, taskNode: node,
                                })))
                                setNodeActionStep(null)
                                setNodeActionBusy(false)
                                return
                              }
                            }
                            // Guests that stay on the node (local storage, forced past a
                            // partial drain) are left to PVE: the node command stops them
                            // through pve-guests.service. Stopping them from here first would
                            // also stop ProxCenter when it runs in one of them, and the node
                            // command below would never be sent (#1001).
                          }
  
                          // Step 2: Enter maintenance mode (cluster only), unless the drain did
                          if (isClusterNode && !maintenanceDone && !nodeActionDrain?.maintenance_enabled) {
                            setNodeActionStep(t('inventory.nodeActionMaintenanceStep'))
                            try {
                              await fetch(
                                `/api/v1/connections/${encodeURIComponent(connId)}/nodes/${encodeURIComponent(node)}/maintenance`,
                                { method: 'POST' }
                              )
                            } catch {
                              // Non-blocking
                            }
                          }
  
                          // Step 3: Execute reboot/shutdown
                          setNodeActionStep(t('inventory.nodeActionExecuteStep', { action: nodeActionDialog.action }))
                          const res = await fetch(
                            `/api/v1/connections/${encodeURIComponent(connId)}/nodes/${encodeURIComponent(node)}/status`,
                            { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ command: nodeActionDialog.action }) }
                          )
                          const json = await res.json()
                          if (!res.ok || json.error) throw new Error(json.error || `HTTP ${res.status}`)
  
                          toast.success(nodeActionDialog.action === 'reboot' ? t('inventory.nodeRebootSuccess') : t('inventory.nodeShutdownSuccess'))
                          setNodeActionDialog(null)
                          setNodeActionDrain(null)
                          setNodeActionPlacement('auto')
                          setNodeActionStep(null)
                          setNodeActionMigrateTarget('')
                          setNodeActionFailedVms([])
                          setNodeActionShutdownFailed(false)
                          fetch('/api/v1/inventory/poll', { method: 'POST' }).catch(() => {})
                        } catch (e: any) {
                          toast.error(`${t('common.error')}: ${e?.message || e}`)
                          setNodeActionStep(null)
                        } finally {
                          setNodeActionBusy(false)
                        }
                      }}
                    >
                      {t('common.confirm')}
                    </Button>
                  </DialogActions>
                </Dialog>
        )
      })()}

      {/* Dialog Créer VM */}
      <CreateVmDialog
        open={createVmDialogOpen}
        onClose={() => setCreateVmDialogOpen(false)}
        allVms={allVms}
        onCreated={handleVmCreated}
        defaultConnId={effectiveCreateDefaults.connId}
        defaultNode={effectiveCreateDefaults.node}
      />

      {/* Dialog Créer LXC */}
      <CreateLxcDialog
        open={createLxcDialogOpen}
        onClose={() => setCreateLxcDialogOpen(false)}
        allVms={allVms}
        onCreated={handleLxcCreated}
        defaultConnId={effectiveCreateDefaults.connId}
        defaultNode={effectiveCreateDefaults.node}
      />

      {/* Dialogs Hardware */}
      {selection?.type === 'vm' && (() => {
        const { connId, node, vmid, type } = parseVmId(selection.id)
        const existingDisks = data?.disksInfo?.map((d: any) => d.id) || []
        const existingNets = data?.networkInfo?.map((n: any) => n.id) || []
        
        return (
          <>
            <AddDiskDialog
              open={addDiskDialogOpen}
              onClose={() => setAddDiskDialogOpen(false)}
              onSave={handleSaveDisk}
              connId={connId}
              node={node}
              vmid={vmid}
              existingDisks={existingDisks}
            />
            
            <AddNetworkDialog
              open={addNetworkDialogOpen}
              onClose={() => setAddNetworkDialogOpen(false)}
              onSave={handleSaveNetwork}
              connId={connId}
              node={node}
              vmid={vmid}
              vmType={data?.vmType}
              existingNets={existingNets}
            />
            
            <EditScsiControllerDialog
              open={editScsiControllerDialogOpen}
              onClose={() => setEditScsiControllerDialogOpen(false)}
              onSave={handleSaveScsiController}
              currentController={data?.optionsInfo?.scsihw || 'virtio-scsi-single'}
            />
            
            <EditDiskDialog
              canEditHardware={canEditHardware}
              canChangeMedia={canChangeMedia}
              open={editDiskDialogOpen}
              onClose={() => {
                setEditDiskDialogOpen(false)
                setSelectedDisk(null)
              }}
              onSave={handleEditDisk}
              onDelete={handleDetachDisk}
              onResize={handleResizeDisk}
              onMoveStorage={handleMoveDisk}
              connId={connId}
              node={node}
              guestType={type}
              vmid={vmid}
              canDeleteSnapshots={canSnapshot}
              disk={selectedDisk}
              existingDisks={data?.disksInfo?.map((d: any) => d.id) || []}
              controller={selectedDisk ? diskControllerLabel(selectedDisk.id, data?.optionsInfo?.scsihw || data?.systemInfo?.scsihw)?.label : undefined}
              initialTab={editDiskInitialTab}
              guestRunning={['running', 'paused'].includes(data?.vmRealStatus || data?.status)}
            />

            <EditNetworkDialog
              open={editNetworkDialogOpen}
              onClose={() => {
                setEditNetworkDialogOpen(false)
                setSelectedNetwork(null)
              }}
              onSave={handleSaveNetwork}
              onDelete={handleDeleteNetwork}
              connId={connId}
              node={node}
              vmType={data?.vmType}
              network={selectedNetwork}
            />

            <AddOtherHardwareDialog
              open={addOtherHardwareDialogOpen}
              onClose={() => setAddOtherHardwareDialogOpen(false)}
              onSave={handleSaveDisk}
              connId={connId}
              node={node}
              vmid={vmid}
              existingHardware={[
                ...(data?.disksInfo?.map((d: any) => d.id) || []),
                ...(data?.otherHardwareInfo?.map((h: any) => h.id) || []),
                ...(data?.cloudInitConfig?.drive ? ['cloudinit'] : []),
              ]}
            />

            <EditOtherHardwareDialog
              open={editOtherHardwareDialogOpen}
              onClose={() => {
                setEditOtherHardwareDialogOpen(false)
                setSelectedOtherHardware(null)
              }}
              onSave={handleSaveDisk}
              onDelete={async (id: string) => { await handleSaveDisk({ delete: id }) }}
              connId={connId}
              node={node}
              hardware={selectedOtherHardware}
            />

            {/* Dialog de migration */}
            <MigrateVmDialog
              open={migrateDialogOpen}
              onClose={() => setMigrateDialogOpen(false)}
              onMigrate={handleMigrateVm}
              onCrossClusterMigrate={handleCrossClusterMigrate}
              connId={connId}
              currentNode={node}
              vmName={data?.name || `VM ${vmid}`}
              vmid={vmid}
              vmStatus={data?.vmRealStatus || data?.status || 'unknown'}
              vmType={type as 'qemu' | 'lxc'}
              isCluster={selectedVmIsCluster}
            />
            
            {/* Dialog de clonage */}
            <CloneVmDialog
              open={cloneDialogOpen}
              onClose={() => setCloneDialogOpen(false)}
              onClone={handleCloneVm}
              connId={connId}
              currentNode={node}
              vmName={data?.name || `VM ${vmid}`}
              vmid={vmid}
              vmType={type}
              nextVmid={nextVmidOnConnection(allVms, connId)}
              existingVmids={usedVmidsOnConnection(allVms, connId)}
              pools={[]}
            />
          </>
        )
      })()}
      
      {/* Dialog de migration depuis la table (hors du contexte VM sélectionnée) */}
      {tableMigrateVm && (
        <MigrateVmDialog
          open={!!tableMigrateVm}
          onClose={() => setTableMigrateVm(null)}
          onMigrate={handleTableMigrateVm}
          onCrossClusterMigrate={handleTableCrossClusterMigrate}
          connId={tableMigrateVm.connId}
          currentNode={tableMigrateVm.node}
          vmName={tableMigrateVm.name}
          vmid={tableMigrateVm.vmid}
          vmStatus={tableMigrateVm.status}
          vmType={tableMigrateVm.type as 'qemu' | 'lxc'}
          isCluster={tableMigrateVm.isCluster}
        />
      )}
      
      {/* Dialog de clonage depuis la table (hors du contexte VM sélectionnée) */}
      {tableCloneVm && (
        <CloneVmDialog
          open={!!tableCloneVm}
          onClose={() => setTableCloneVm(null)}
          onClone={handleTableCloneVm}
          connId={tableCloneVm.connId}
          currentNode={tableCloneVm.node}
          vmName={tableCloneVm.name}
          vmid={tableCloneVm.vmid}
          vmType={tableCloneVm.type}
          nextVmid={nextVmidOnConnection(allVms, tableCloneVm.connId)}
          existingVmids={usedVmidsOnConnection(allVms, tableCloneVm.connId)}
          pools={[]}
        />
      )}
      
      {/* Dialog d'édition d'option VM */}
      <Dialog open={!!editOptionDialog} onClose={() => setEditOptionDialog(null)} maxWidth="sm" fullWidth>
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <i className="ri-settings-3-line" style={{ fontSize: 20 }} />
          {t('common.edit')}: {editOptionDialog?.label}
        </DialogTitle>
        <DialogContent sx={{ pt: '20px !important' }}>
          <Box>
            {editOptionError && (
              <Alert severity="error" sx={{ mb: 2 }}>{editOptionError}</Alert>
            )}
            {editOptionDialog?.type === 'text' && (
              <TextField
                fullWidth
                size="small"
                label={editOptionDialog.label}
                value={editOptionValue}
                onChange={(e) => setEditOptionValue(e.target.value)}
                multiline={editOptionDialog.key === 'description'}
                rows={editOptionDialog.key === 'description' ? 3 : 1}
                autoFocus
              />
            )}
            {editOptionDialog?.type === 'boolean' && (
              <FormControlLabel
                control={
                  <Switch 
                    checked={editOptionValue === true || editOptionValue === '1' || editOptionValue === 1}
                    onChange={(e) => setEditOptionValue(e.target.checked ? 1 : 0)}
                  />
                }
                label={editOptionDialog.label}
              />
            )}
            {editOptionDialog?.type === 'select' && editOptionDialog.options && (
              <FormControl fullWidth size="small">
                <InputLabel>{editOptionDialog.label}</InputLabel>
                <Select
                  value={editOptionValue}
                  onChange={(e) => setEditOptionValue(e.target.value)}
                  label={editOptionDialog.label}
                >
                  {editOptionDialog.options.map((opt) => (
                    <MenuItem key={opt.value} value={opt.value}>{opt.label}</MenuItem>
                  ))}
                </Select>
              </FormControl>
            )}
            {editOptionDialog?.type === 'hotplug' && (() => {
              const raw = typeof editOptionValue === 'string' ? editOptionValue.toLowerCase() : ''
              const current = raw.split(',').map((s: string) => s.trim()).filter(Boolean)
              const toggle = (field: string) => {
                const next = current.includes(field) ? current.filter((f: string) => f !== field) : [...current, field]
                setEditOptionValue(next.join(','))
              }
              return (
                <Stack spacing={1}>
                  {HOTPLUG_DEVICES.map(device => (
                    <FormControlLabel
                      key={device.key}
                      control={<Checkbox checked={current.includes(device.key)} onChange={() => toggle(device.key)} />}
                      label={
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                          <Box component="i" className={device.icon} sx={{ fontSize: 16, opacity: 0.6 }} />
                          {device.label}
                        </Box>
                      }
                    />
                  ))}
                </Stack>
              )
            })()}
            {editOptionDialog?.type === 'features' && (() => {
              // Container features (#566): the value is the PVE property string,
              // each checkbox flips one toggle and the helper rebuilds the string.
              const raw = typeof editOptionValue === 'string' ? editOptionValue : ''
              const enabled = parseLxcFeatures(raw).enabled
              const unprivileged = editOptionDialog.unprivileged ?? true
              return (
                <Stack spacing={1}>
                  {LXC_FEATURES.map(feature => {
                    const locked = !canEditLxcFeature(feature.key, unprivileged)
                    return (
                    <FormControlLabel
                      key={feature.key}
                      control={<Checkbox checked={enabled.includes(feature.key)} disabled={locked} onChange={() => { if (!locked) setEditOptionValue(toggleLxcFeature(raw, feature.key)) }} />}
                      label={
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                          <Box component="i" className={feature.icon} sx={{ fontSize: 16, opacity: 0.6 }} />
                          {t(feature.labelKey)}
                        </Box>
                      }
                    />
                    )
                  })}
                  <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('inventory.lxcFeaturesHint')}</Typography>
                </Stack>
              )
            })()}
            {editOptionDialog?.type === 'vga' && (() => {
              const MEMORY_CAPABLE = new Set(['std', 'cirrus', 'vmware', 'qxl', 'virtio', 'virtio-gl'])
              const raw = typeof editOptionValue === 'string' ? editOptionValue : ''
              const parts = raw.split(',').map((p: string) => p.trim()).filter(Boolean)
              const vgaType = parts[0] || 'std'
              const memMatch = parts.slice(1).find((p: string) => p.startsWith('memory='))
              const memory = memMatch ? Number.parseInt(memMatch.split('=')[1], 10) : Number.NaN
              const memoryCapable = MEMORY_CAPABLE.has(vgaType)
              const memoryValue = memoryCapable ? (Number.isFinite(memory) ? memory : 16) : undefined
              const clipboardMatch = parts.slice(1).find((p: string) => p.startsWith('clipboard='))
              // MUI Select doesn't handle empty-string values cleanly, so we use
              // "default" as the sentinel for "no explicit clipboard" (which
              // means SPICE if the display is SPICE, per PVE).
              const clipboard = clipboardMatch ? clipboardMatch.split('=')[1] : 'default'
              // Build the PVE VGA string. Omit `memory=16` (PVE default) and
              // `clipboard=default` (our sentinel) to keep configs clean.
              const buildValue = (nextType: string, nextMemory: number | undefined, nextClipboard: string): string => {
                const segments = [nextType]
                if (MEMORY_CAPABLE.has(nextType) && typeof nextMemory === 'number' && nextMemory !== 16) {
                  segments.push(`memory=${nextMemory}`)
                }
                if (MEMORY_CAPABLE.has(nextType) && nextClipboard && nextClipboard !== 'default') {
                  segments.push(`clipboard=${nextClipboard}`)
                }
                return segments.join(',')
              }
              return (
                <Stack spacing={2}>
                  <FormControl fullWidth size="small">
                    <InputLabel>{editOptionDialog.label}</InputLabel>
                    <Select
                      value={vgaType}
                      onChange={(e) => {
                        const nextType = String(e.target.value)
                        const nextMem = MEMORY_CAPABLE.has(nextType) ? (memoryValue ?? 16) : undefined
                        const nextClip = MEMORY_CAPABLE.has(nextType) ? clipboard : ''
                        setEditOptionValue(buildValue(nextType, nextMem, nextClip))
                      }}
                      label={editOptionDialog.label}
                    >
                      {(editOptionDialog.options || []).map((opt) => (
                        <MenuItem key={opt.value} value={opt.value}>{opt.label}</MenuItem>
                      ))}
                    </Select>
                  </FormControl>
                  {memoryCapable && (
                    <>
                      <NumericTextField
                        fullWidth
                        size="small"
                        type="number"
                        label={t('inventory.displayMemory')}
                        helperText={t('inventory.displayMemoryHelper')}
                        slotProps={{ htmlInput: { min: 4, max: 512, step: 1 }, input: { endAdornment: <InputAdornment position="end">MB</InputAdornment> } }}
                        value={memoryValue ?? 16}
                        onChange={(n) => setEditOptionValue(buildValue(vgaType, n, clipboard))}
                        fallback={16}
                        min={4}
                        max={512}
                      />
                      <FormControl fullWidth size="small">
                        <InputLabel>{t('inventory.displayClipboard')}</InputLabel>
                        <Select
                          value={clipboard}
                          onChange={(e) => setEditOptionValue(buildValue(vgaType, memoryValue, String(e.target.value)))}
                          label={t('inventory.displayClipboard')}
                        >
                          <MenuItem value="default">{t('inventory.displayClipboardDefault')}</MenuItem>
                          <MenuItem value="vnc">{t('inventory.displayClipboardVnc')}</MenuItem>
                        </Select>
                        <Typography variant="caption" sx={{ color: 'text.secondary', mt: 0.5 }}>
                          {t('inventory.displayClipboardHelper')}
                        </Typography>
                      </FormControl>
                    </>
                  )}
                </Stack>
              )
            })()}
          </Box>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setEditOptionDialog(null)} disabled={editOptionSaving}>{t('common.cancel')}</Button>
          <Button 
            variant="contained" 
            onClick={handleSaveOption}
            disabled={editOptionSaving}
            startIcon={editOptionSaving ? <CircularProgress size={16} /> : <i className="ri-save-line" />}
          >
            {editOptionSaving ? t('common.saving') : t('common.save')}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Dialog Créer/Modifier Groupe HA */}
      {selection?.type === 'cluster' && (
        <HaGroupDialog
          open={haGroupDialogOpen}
          onClose={() => {
            setHaGroupDialogOpen(false)
            setEditingHaGroup(null)
          }}
          group={editingHaGroup}
          connId={selection.id}
          availableNodes={data?.nodesData?.map((n: any) => n.node) || []}
          onSaved={() => {
            setHaGroupDialogOpen(false)
            setEditingHaGroup(null)
            loadClusterHa(selection.id)
          }}
        />
      )}

      {/* Dialog Supprimer Groupe HA */}
      <Dialog 
        open={!!deleteHaGroupDialog} 
        onClose={() => setDeleteHaGroupDialog(null)}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1, color: 'error.main' }}>
          <i className="ri-delete-bin-line" style={{ fontSize: 20 }} />
          {t('drs.deleteHaGroup')}
        </DialogTitle>
        <DialogContent>
          <Typography>
            {t('inventoryPage.deleteGroupConfirm')} <strong>{deleteHaGroupDialog?.group}</strong> ?
          </Typography>
          <Alert severity="warning" sx={{ mt: 2 }}>
            {t('inventoryPage.resourcesWillBeDisassociated')}
          </Alert>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setDeleteHaGroupDialog(null)}>{t('common.cancel')}</Button>
          <Button 
            variant="contained" 
            color="error"
            onClick={async () => {
              if (!selection || !deleteHaGroupDialog) return

              try {
                const res = await fetch(
                  `/api/v1/connections/${encodeURIComponent(selection.id)}/ha/groups/${encodeURIComponent(deleteHaGroupDialog.group)}`,
                  { method: 'DELETE' }
                )

                if (!res.ok) {
                  const err = await res.json()

                  showSnackbar(err.error || t('errors.deleteError'), 'error')

return
                }

                setDeleteHaGroupDialog(null)
                loadClusterHa(selection.id)
              } catch (e: any) {
                showSnackbar(e.message || t('errors.deleteError'), 'error')
              }
            }}
          >
            {t('common.delete')}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Dialog Créer/Modifier Affinity Rule (PVE 9+) */}
      {selection?.type === 'cluster' && clusterPveMajorVersion >= 9 && (
        <HaRuleDialog
          open={haRuleDialogOpen}
          onClose={() => {
            setHaRuleDialogOpen(false)
            setEditingHaRule(null)
          }}
          rule={editingHaRule}
          ruleType={haRuleType}
          connId={selection.id}
          availableNodes={data?.nodesData || []}
          availableResources={clusterHaResources}
          allVms={allVms}
          nodeAffinityDirection={nodeAffinityDirection}
          onSaved={() => {
            setHaRuleDialogOpen(false)
            setEditingHaRule(null)
            loadClusterHa(selection.id)
          }}
        />
      )}

      {/* Dialog Supprimer Affinity Rule */}
      <Dialog 
        open={!!deleteHaRuleDialog} 
        onClose={() => setDeleteHaRuleDialog(null)}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1, color: 'error.main' }}>
          <i className="ri-delete-bin-line" style={{ fontSize: 20 }} />
          {t('drs.deleteAffinityRule')}
        </DialogTitle>
        <DialogContent>
          <Typography>
            {t('common.deleteConfirmation')} <strong>{deleteHaRuleDialog?.rule}</strong>?
          </Typography>
          <Alert severity="warning" sx={{ mt: 2 }}>
            {t('common.warning')}
          </Alert>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setDeleteHaRuleDialog(null)}>{t('common.cancel')}</Button>
          <Button 
            variant="contained" 
            color="error"
            onClick={async () => {
              if (!selection || !deleteHaRuleDialog) return

              try {
                const res = await fetch(
                  `/api/v1/connections/${encodeURIComponent(selection.id)}/ha/affinity-rules/${encodeURIComponent(deleteHaRuleDialog.rule)}`,
                  { method: 'DELETE' }
                )

                if (!res.ok) {
                  const err = await res.json()

                  showSnackbar(err.error || t('errors.deleteError'), 'error')

return
                }

                setDeleteHaRuleDialog(null)
                loadClusterHa(selection.id)
              } catch (e: any) {
                showSnackbar(e.message || t('errors.deleteError'), 'error')
              }
            }}
          >
            {t('common.delete')}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Dialog de confirmation d'action VM */}
      <Dialog 
        open={!!confirmAction} 
        onClose={() => !confirmActionLoading && setConfirmAction(null)}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          {confirmAction?.action === 'stop' && <i className="ri-stop-circle-line" style={{ fontSize: 24, color: '#f44336' }} />}
          {confirmAction?.action === 'shutdown' && <i className="ri-shut-down-line" style={{ fontSize: 24, color: '#ff9800' }} />}
          {confirmAction?.action === 'suspend' && <i className="ri-pause-circle-line" style={{ fontSize: 24, color: '#2196f3' }} />}
          {confirmAction?.action === 'reboot' && <i className="ri-restart-line" style={{ fontSize: 24, color: '#ff9800' }} />}
          {confirmAction?.action === 'info' && <i className="ri-information-line" style={{ fontSize: 24, color: '#ff9800' }} />}
          {confirmAction?.action === 'delete-snapshot' && <i className="ri-delete-bin-line" style={{ fontSize: 24, color: '#f44336' }} />}
          {confirmAction?.action === 'delete-all-snapshots' && <i className="ri-delete-bin-line" style={{ fontSize: 24, color: '#f44336' }} />}
          {confirmAction?.action === 'restore-snapshot' && <i className="ri-history-line" style={{ fontSize: 24, color: '#ff9800' }} />}
          {confirmAction?.action === 'disable-ha' && <i className="ri-shield-cross-line" style={{ fontSize: 24, color: '#ff9800' }} />}
          {confirmAction?.title}
        </DialogTitle>
        <DialogContent>
          {confirmAction?.vmName && (
            <Typography sx={{ mb: 1 }}>
              <strong>{confirmAction.vmName}</strong>
            </Typography>
          )}
          <Typography variant="body2" sx={{ opacity: 0.8, whiteSpace: 'pre-line', mt: confirmAction?.vmName ? 0 : 2 }}>
            {confirmAction?.message}
          </Typography>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          {confirmAction?.action !== 'info' && (
            <Button onClick={() => setConfirmAction(null)} disabled={confirmActionLoading}>
              {t('common.cancel')}
            </Button>
          )}
          <Button 
            variant="contained" 
            color={
              confirmAction?.action === 'stop' || confirmAction?.action === 'delete-snapshot' || confirmAction?.action === 'delete-all-snapshots'
                ? 'error'
                : confirmAction?.action === 'info' 
                  ? 'primary' 
                  : 'warning'
            }
            onClick={confirmAction?.onConfirm}
            disabled={confirmActionLoading}
            startIcon={confirmActionLoading ? <CircularProgress size={16} /> : null}
          >
            {confirmActionLoading ? t('common.loading') : confirmAction?.action === 'info' ? t('common.ok') : t('common.confirm')}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Dialog de création de sauvegarde */}
      <Dialog
        open={createBackupDialogOpen}
        onClose={() => !creatingBackup && setCreateBackupDialogOpen(false)}
        maxWidth="sm"
        fullWidth
      >
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <i className="ri-hard-drive-2-line" style={{ fontSize: 24 }} />
          {t('audit.actions.backup')}
        </DialogTitle>
        <DialogContent>
          <Stack spacing={2} sx={{ mt: 1 }}>
            {backupStorages.length === 0 ? (
              <Alert severity="warning">{t('backups.noBackupTarget')}</Alert>
            ) : (
              <FormControl fullWidth size="small">
                <InputLabel>{t('backups.backupStorage')}</InputLabel>
                <Select
                  value={backupStorage}
                  onChange={(e) => setBackupStorage(e.target.value)}
                  label={t('backups.backupStorage')}
                >
                  {backupStorages.map((s) => (
                    <MenuItem key={s.storage} value={s.storage}>
                      {s.storage} ({s.type})
                    </MenuItem>
                  ))}
                </Select>
              </FormControl>
            )}
            
            <FormControl fullWidth size="small">
              <InputLabel>{t('inventory.backupMode')}</InputLabel>
              <Select
                value={backupMode}
                onChange={(e) => setBackupMode(e.target.value as any)}
                label={t('inventory.backupMode')}
              >
                <MenuItem value="snapshot">{t('audit.actions.snapshot')}</MenuItem>
                <MenuItem value="suspend">{t('audit.actions.suspend')}</MenuItem>
                <MenuItem value="stop">{t('audit.actions.stop')}</MenuItem>
              </Select>
            </FormControl>
            
            <FormControl fullWidth size="small">
              <InputLabel>{t('inventory.backupCompression')}</InputLabel>
              <Select
                value={backupCompress}
                onChange={(e) => setBackupCompress(e.target.value as any)}
                label={t('inventory.backupCompression')}
              >
                <MenuItem value="zstd">{t('inventoryPage.zstdRecommended')}</MenuItem>
                <MenuItem value="lzo">{t('inventoryPage.lzoFast')}</MenuItem>
                <MenuItem value="gzip">{t('inventory.backupGzip')}</MenuItem>
                <MenuItem value="none">{t('common.none')}</MenuItem>
              </Select>
            </FormControl>
            
            <TextField
              fullWidth
              size="small"
              label={t('inventoryPage.noteOptional')}
              value={backupNote}
              onChange={(e) => setBackupNote(e.target.value)}
              multiline
              rows={2}
            />
            
            {data?.vmRealStatus === 'running' && backupMode === 'stop' && (
              <Alert severity="warning">
                {t('common.warning')}
              </Alert>
            )}
          </Stack>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setCreateBackupDialogOpen(false)} disabled={creatingBackup}>
            {t('common.cancel')}
          </Button>
          <Button
            variant="contained"
            disabled={creatingBackup || !backupStorage}
            onClick={async () => {
              if (!selection || selection.type !== 'vm' || !backupStorage) return
              
              const { connId, node, vmid } = parseVmId(selection.id)
              
              setCreatingBackup(true)

              try {
                const params: Record<string, any> = {
                  storage: backupStorage,
                  mode: backupMode,
                  compress: backupCompress,
                  vmid: vmid,
                }

                if (backupNote) params.notes = backupNote
                
                const res = await fetch(
                  `/api/v1/connections/${encodeURIComponent(connId)}/nodes/${encodeURIComponent(node)}/vzdump`,
                  {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(params)
                  }
                )
                
                if (!res.ok) {
                  const err = await res.json().catch(() => ({}))

                  throw new Error(err?.error || `HTTP ${res.status}`)
                }
                
                setCreateBackupDialogOpen(false)
                showSnackbar(t('backups.backupStarted'), 'success')
                
                // Recharger les backups après un délai
                // La sauvegarde qui vient d'être lancée peut être un vzdump sur
                // un stockage PVE : on rebalaye, sinon elle n'apparaîtrait pas.
                setTimeout(() => {
                  if (selection?.type === 'vm') {
                    const { connId, node, type: vmType, vmid } = parseVmId(selection.id)

                    loadBackups(vmid, vmType, connId, { node, scanVzdump: true })
                  }
                }, 5000)
              } catch (e: any) {
                showSnackbar(`${t('common.error')}: ${e?.message || e}`, 'error')
              } finally {
                setCreatingBackup(false)
              }
            }}
            startIcon={creatingBackup ? <CircularProgress size={16} /> : <i className="ri-save-line" />}
          >
            {creatingBackup ? t('common.loading') : t('common.create')}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Dialog de suppression de VM */}
      <Dialog
        open={deleteVmDialogOpen}
        onClose={() => !deletingVm && setDeleteVmDialogOpen(false)}
        maxWidth="sm"
        fullWidth
      >
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1, flexWrap: 'wrap' }}>
          <i className="ri-delete-bin-line" style={{ fontSize: 24, color: 'var(--mui-palette-error-main)' }} />
          {t('inventory.deleteVm')}
          <StatusIcon
            type="vm"
            status={data?.vmRealStatus || data?.status}
            vmType={data?.vmType}
            template={data?.isTemplate}
            size={22}
          />
          <Box component="span" sx={{ fontWeight: 700, color: 'text.primary' }}>
            {data?.title || 'VM'}
            <Box component="span" sx={{ fontWeight: 400, opacity: 0.6, ml: 0.5 }}>
              (ID: {selection?.type === 'vm' ? parseVmId(selection.id).vmid : ''})
            </Box>
          </Box>
        </DialogTitle>
        <DialogContent>
          <Alert severity="error" sx={{ mt: 3, mb: 3 }}>
            <Typography variant="body2" sx={{ fontWeight: 600 }}>
              {t('common.warning')}
            </Typography>
            <Typography variant="body2" sx={{ mt: 0.5 }}>
              {t('common.deleteConfirmation')}
            </Typography>
          </Alert>

          <FormControlLabel
            control={
              <Switch
                checked={deleteVmPurge}
                onChange={(e) => setDeleteVmPurge(e.target.checked)}
              />
            }
            label={t('inventory.deleteVmDisks')}
            sx={{ mb: 3 }}
          />
          
          <Typography variant="body2" sx={{ mb: 1 }}>
            {t('inventory.deleteVmConfirmHint')} <strong>{selection?.type === 'vm' ? parseVmId(selection.id).vmid : ''}</strong> {t('common.or')} <strong>{data?.title}</strong>
          </Typography>
          <TextField
            fullWidth
            size="small"
            value={deleteVmConfirmText}
            onChange={(e) => setDeleteVmConfirmText(e.target.value)}
            error={deleteVmConfirmText !== '' && deleteVmConfirmText !== (selection?.type === 'vm' ? parseVmId(selection.id).vmid : '') && deleteVmConfirmText !== data?.title}
            autoFocus
          />
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setDeleteVmDialogOpen(false)} disabled={deletingVm}>
            {t('common.cancel')}
          </Button>
          <Button
            variant="contained"
            color="error"
            disabled={
              deletingVm || 
              (deleteVmConfirmText !== (selection?.type === 'vm' ? parseVmId(selection.id).vmid : '') && 
               deleteVmConfirmText !== data?.title)
            }
            onClick={handleDeleteVm}
            startIcon={deletingVm ? <CircularProgress size={16} /> : <i className="ri-delete-bin-line" />}
          >
            {deletingVm ? t('common.deleting') : t('common.delete')}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Dialog de conversion en template */}
      <Dialog
        open={convertTemplateDialogOpen}
        onClose={() => !convertingTemplate && setConvertTemplateDialogOpen(false)}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          <i className="ri-file-text-line" style={{ fontSize: 24 }} />
          {t('templates.convertToTemplate')}
        </DialogTitle>
        <DialogContent>
          <Alert severity="warning" sx={{ mb: 2 }}>
            <Typography variant="body2" sx={{ fontWeight: 600 }}>
              {t('templates.convertWarning')}
            </Typography>
          </Alert>
          <Box sx={{ p: 2, bgcolor: 'action.hover', borderRadius: 2 }}>
            <Typography variant="body2" sx={{ opacity: 0.7 }}>VM:</Typography>
            <Typography variant="h6" sx={{ fontWeight: 700 }}>
              {data?.title || 'VM'} <Typography component="span" variant="body2" sx={{ opacity: 0.6 }}>(ID: {selection?.type === 'vm' ? parseVmId(selection.id).vmid : ''})</Typography>
            </Typography>
          </Box>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setConvertTemplateDialogOpen(false)} disabled={convertingTemplate}>
            {t('common.cancel')}
          </Button>
          <Button
            variant="contained"
            onClick={handleConvertTemplate}
            disabled={convertingTemplate}
            startIcon={convertingTemplate ? <CircularProgress size={16} /> : <i className="ri-file-text-line" />}
          >
            {convertingTemplate ? t('common.loading') : t('templates.convert')}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Dialog d'erreur Unlock */}
      {unlockErrorDialog.open && (
        <Dialog
          open={true}
          onClose={() => setUnlockErrorDialog({ open: false, error: '' })}
          maxWidth="sm"
          fullWidth
        >
          <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <i className="ri-error-warning-line" style={{ fontSize: 24, color: '#f59e0b' }} />
            {t('inventory.unlockError')}
          </DialogTitle>
          <DialogContent>
            <Alert severity="warning" sx={{ mb: 2 }}>
              {unlockErrorDialog.error}
            </Alert>
            {unlockErrorDialog.hint && (
              <Box sx={{
                bgcolor: 'action.hover',
                borderRadius: 1,
                p: 2,
                fontFamily: 'monospace',
                fontSize: 14
              }}>
                <Typography variant="caption" sx={{ color: 'text.secondary', display: 'block', mb: 1 }}>
                  {t('inventory.unlockHint')}
                </Typography>
                <code style={{
                  backgroundColor: 'rgba(0,0,0,0.3)',
                  padding: '4px 8px',
                  borderRadius: 4,
                  userSelect: 'all'
                }}>
                  {unlockErrorDialog.hint}
                </code>
              </Box>
            )}
          </DialogContent>
          <DialogActions>
            <Button onClick={() => setUnlockErrorDialog({ open: false, error: '' })}>
              {t('common.close')}
            </Button>
          </DialogActions>
        </Dialog>
      )}

      {/* "Migrate all VMs" is a host drain (#248): the orchestrator places
          each guest instead of the browser sending everything to one node. */}
      {bulkActionDialog.open && bulkActionDialog.action === 'migrate-all' && bulkActionDialog.node && (
        <HostDrainDialog
          open
          mode="migrate-all"
          connId={bulkActionDialog.node.connId}
          node={bulkActionDialog.node.node}
          otherNodes={((data?.nodesData || []) as any[])
            .filter((n: any) => n.node !== bulkActionDialog.node?.node && n.status === 'online')
            .map((n: any) => n.node as string)}
          onClose={() => setBulkActionDialog({ open: false, action: null, node: null, targetNode: '' })}
          onStarted={() => setTimeout(() => fetch('/api/v1/inventory/poll', { method: 'POST' }).catch(() => {}), 2000)}
        />
      )}

      {/* Dialog de confirmation pour les bulk actions */}
      <Dialog
        open={bulkActionDialog.open && bulkActionDialog.action !== 'migrate-all'}
        onClose={() => setBulkActionDialog({ open: false, action: null, node: null, targetNode: '' })}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          {bulkActionDialog.action === 'start-all' && (
            <><PlayArrowIcon sx={{ color: 'success.main' }} />{t('bulkActions.startAllVms')}</>
          )}
          {bulkActionDialog.action === 'shutdown-all' && (
            <><PowerSettingsNewIcon sx={{ color: 'warning.main' }} />{t('bulkActions.shutdownAllVms')}</>
          )}
          {bulkActionDialog.action === 'stop-all' && (
            <><StopIcon sx={{ color: 'error.main' }} />{t('bulkActions.stopAllVms')}</>
          )}
        </DialogTitle>
        <DialogContent>
          <Box sx={{ mb: 2 }}>
            <Typography variant="body2" sx={{ color: 'text.secondary', mb: 1 }}>
              {t('common.node')}: <strong>{bulkActionDialog.node?.name}</strong>
            </Typography>
            <Typography variant="body2" sx={{ color: 'text.secondary' }}>
              VMs: <strong>{bulkActionDialog.node?.vms ?? 0}</strong>
            </Typography>
          </Box>

          {bulkActionDialog.action === 'start-all' && (
            <Alert severity="info" sx={{ mb: 2 }}>
              {t('bulkActions.confirmStartAll')}
            </Alert>
          )}
          {bulkActionDialog.action === 'shutdown-all' && (
            <Alert severity="warning" sx={{ mb: 2 }}>
              {t('bulkActions.confirmShutdownAll')}
            </Alert>
          )}
          {bulkActionDialog.action === 'stop-all' && (
            <Alert severity="error" sx={{ mb: 2 }}>
              {t('bulkActions.confirmStopAll')}
            </Alert>
          )}
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setBulkActionDialog({ open: false, action: null, node: null, targetNode: '' })}>
            {t('common.cancel')}
          </Button>
          <Button
            variant="contained"
            color={
              bulkActionDialog.action === 'start-all' ? 'success' :
              bulkActionDialog.action === 'stop-all' ? 'error' :
              bulkActionDialog.action === 'shutdown-all' ? 'warning' : 'primary'
            }
            onClick={executeBulkAction}
          >
            {t('common.confirm')}
          </Button>
        </DialogActions>
      </Dialog>

      {/* ESXi / XCP-ng Migration Dialog */}
      {/* The review step (#317) carries a five-column NIC table: it gets the wider dialog. */}
      <Dialog open={!!esxiMigrateVm} onClose={() => { if (!migStarting) setEsxiMigrateVm(null) }} maxWidth="md" fullWidth>
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
          <img src={esxiMigrateVm?.hostType === 'nutanix' ? '/images/nutanix-logo.svg' : esxiMigrateVm?.hostType === 'hyperv' ? '/images/hyperv-logo.svg' : esxiMigrateVm?.hostType === 'xcpng' ? '/images/xcpng-logo.svg' : '/images/esxi-logo.svg'} alt="" width={22} height={22} />
          {t('inventoryPage.esxiMigration.migrateToProxmox')}
        </DialogTitle>
        <DialogContent>
          {/* Step 1, the form. Anything but an explicit 'review' shows it, so a
              caller not wired for the review step (#317) still gets the form. */}
          {esxiMigrateVm && !migJobId && migStep !== 'review' && (
            <Stack spacing={2.5} sx={{ mt: 1 }}>
              {/* Two columns (#317): where the VM goes on the left, how it gets
                  there on the right; stacked on a narrow screen. */}
              {/* Both columns end on the same line: the grid stretches them, the
                  Target card grows to fill the left one. */}
              <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' }, gap: 2.5, alignItems: 'stretch' }}>
              <Stack spacing={2.5} data-testid="migration-column-target">
              {/* Source VM info */}
              <Box sx={{ p: 2, borderRadius: 1.5, bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.02)', border: '1px solid', borderColor: 'divider' }}>
                <Typography variant="subtitle2" sx={{ mb: 1, color: 'text.secondary', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.5 }}>{t('inventoryPage.esxiMigration.sourceVm')}</Typography>
                <Typography variant="body1" sx={{ fontWeight: 600 }}>{esxiMigrateVm.name}</Typography>
                <Typography variant="caption" sx={{ color: 'text.secondary' }}>
                  {esxiMigrateVm.connName} — {esxiMigrateVm.cpu || '?'} vCPU · {esxiMigrateVm.memoryMB ? (esxiMigrateVm.memoryMB / 1024).toFixed(1) : '?'} GB RAM
                  {esxiMigrateVm.committed ? ` · ${(esxiMigrateVm.committed / 1073741824).toFixed(1)} GB disk` : ''}
                </Typography>
              </Box>

              {/* Arrow */}
              <Box sx={{ display: 'flex', justifyContent: 'center' }}>
                <i className="ri-arrow-down-line" style={{ fontSize: 24, color: theme.palette.primary.main }} />
              </Box>

              {/* Target config */}
              <Box sx={{ flexGrow: 1, p: 2, borderRadius: 1.5, bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.02)', border: '1px solid', borderColor: 'divider' }}>
                <Typography variant="subtitle2" sx={{ mb: 1.5, color: 'text.secondary', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.5 }}>{t('inventoryPage.esxiMigration.targetProxmox')}</Typography>
                <Stack spacing={2}>
                  <FormControl fullWidth size="small">
                    <InputLabel>{t('inventoryPage.esxiMigration.targetNode')}</InputLabel>
                    <Select
                      value={migTargetConn && migTargetNode ? `${migTargetConn}::${migTargetNode}` : ''}
                      onChange={e => {
                        const val = e.target.value as string
                        const [connId, node] = val.split('::')
                        setMigTargetConn(connId || '')
                        setMigTargetNode(node || '')
                        setMigTargetStorage('')
                        setMigNetworkBridge('')
                      }}
                      label={t('inventoryPage.esxiMigration.targetNode')}
                      renderValue={(val) => {
                        const [connId, node] = (val as string).split('::')
                        const conn = migPveConnections.find((c: any) => c.id === connId)
                        const opt = migNodeOptions.find((o: any) => o.connId === connId && o.node === node)
                        const isCluster = conn?.hosts?.length > 1
                        const isDarkRv = theme.palette.mode === 'dark'
                        if (!conn) return ''
                        return (
                          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                            <Box component="span" sx={{ position: 'relative', display: 'inline-flex', alignItems: 'center', width: 14, height: 14, flexShrink: 0 }}>
                              <img src={isDarkRv ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" width={14} height={14} style={{ opacity: 0.8 }} />
                              <Box sx={{ position: 'absolute', bottom: -2, right: -2, width: 7, height: 7, borderRadius: '50%', bgcolor: opt?.status === 'online' ? 'success.main' : 'error.main', border: '1.5px solid', borderColor: 'background.paper' }} />
                            </Box>
                            <Typography variant="body2" sx={{ fontWeight: 500 }}>{isCluster ? `${node} (${conn.name})` : conn.name}</Typography>
                          </Box>
                        )
                      }}
                    >
                      {migPveConnections.map((conn: any, connIdx: number) => {
                        const isCluster = conn.hosts?.length > 1
                        const isDark = theme.palette.mode === 'dark'
                        const connNodes = migNodeOptions.filter((o: any) => o.connId === conn.id)
                        const items: React.ReactNode[] = []
                        if (connIdx > 0) items.push(<Divider key={`div-${conn.id}`} />)
                        if (isCluster) {
                          // Cluster: header + indented nodes
                          items.push(
                            <MenuItem key={`header-${conn.id}`} disabled sx={{ opacity: '1 !important', py: 0.5, minHeight: 32, bgcolor: isDark ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.03)' }}>
                              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%' }}>
                                <i className="ri-server-fill" style={{ fontSize: 14, opacity: 0.8 }} />
                                <Typography variant="caption" sx={{ fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.5, fontSize: 10, color: 'text.secondary' }}>
                                  {conn.name}
                                </Typography>
                                <Chip size="small" label="Cluster" sx={{ height: 16, fontSize: 9, fontWeight: 600 }} />
                              </Box>
                            </MenuItem>
                          )
                          connNodes.forEach((node: any) => {
                            items.push(
                              <MenuItem key={`${conn.id}::${node.node}`} value={`${conn.id}::${node.node}`} sx={{ pl: 4 }}>
                                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%' }}>
                                  <Box component="span" sx={{ position: 'relative', display: 'inline-flex', alignItems: 'center', width: 14, height: 14, flexShrink: 0 }}>
                                    <img src={isDark ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" width={14} height={14} style={{ opacity: 0.8 }} />
                                    <Box sx={{ position: 'absolute', bottom: -2, right: -2, width: 7, height: 7, borderRadius: '50%', bgcolor: node.status === 'online' ? 'success.main' : 'error.main', border: '1.5px solid', borderColor: 'background.paper' }} />
                                  </Box>
                                  <Typography variant="body2" sx={{ fontWeight: 500 }}>{node.node}</Typography>
                                  {node.ip && <Typography variant="caption" sx={{ opacity: 0.6, ml: 'auto' }}>{node.ip}</Typography>}
                                </Box>
                              </MenuItem>
                            )
                          })
                        } else {
                          // Standalone: single selectable row with connection name
                          const node = connNodes[0]
                          if (node) {
                            items.push(
                              <MenuItem key={`${conn.id}::${node.node}`} value={`${conn.id}::${node.node}`}>
                                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%' }}>
                                  <Box component="span" sx={{ position: 'relative', display: 'inline-flex', alignItems: 'center', width: 14, height: 14, flexShrink: 0 }}>
                                    <img src={isDark ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" width={14} height={14} style={{ opacity: 0.8 }} />
                                    <Box sx={{ position: 'absolute', bottom: -2, right: -2, width: 7, height: 7, borderRadius: '50%', bgcolor: node.status === 'online' ? 'success.main' : 'error.main', border: '1.5px solid', borderColor: 'background.paper' }} />
                                  </Box>
                                  <Typography variant="body2" sx={{ fontWeight: 500 }}>{conn.name}</Typography>
                                  {node.ip && <Typography variant="caption" sx={{ opacity: 0.6, ml: 'auto' }}>{node.ip}</Typography>}
                                </Box>
                              </MenuItem>
                            )
                          }
                        }
                        return items
                      })}
                    </Select>
                  </FormControl>
                  <FormControl fullWidth size="small" error={!!migStoragesError} disabled={!migTargetNode || migStoragesLoading || migStorages.length === 0}>
                    <InputLabel>{t('inventoryPage.esxiMigration.targetStorage')}</InputLabel>
                    <Select
                      value={migTargetStorage}
                      onChange={e => setMigTargetStorage(e.target.value)}
                      label={t('inventoryPage.esxiMigration.targetStorage')}
                      renderValue={(val) => {
                        const s = migStorages.find((s: any) => s.storage === val)
                        if (!s) return ''
                        return (
                          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                            <i className="ri-hard-drive-2-line" style={{ fontSize: 14, opacity: 0.7 }} />
                            <Typography variant="body2" sx={{ fontWeight: 500 }}>{s.storage}</Typography>
                            <Typography variant="caption" sx={{ opacity: 0.5 }}>({s.type})</Typography>
                          </Box>
                        )
                      }}
                    >
                      {migStorages.map((s: any) => {
                        const usedPct = s.total && s.avail ? Math.round(((s.total - s.avail) / s.total) * 100) : 0
                        return (
                          <MenuItem key={s.storage} value={s.storage}>
                            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%' }}>
                              <i className="ri-hard-drive-2-line" style={{ fontSize: 14, opacity: 0.7 }} />
                              <Typography variant="body2" sx={{ fontWeight: 500 }}>{s.storage}</Typography>
                              <Typography variant="caption" sx={{ opacity: 0.5 }}>({s.type})</Typography>
                              <Box sx={{ ml: 'auto', display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 100 }}>
                                <Box sx={{ flex: 1, height: 4, bgcolor: 'action.hover', borderRadius: 0, overflow: 'hidden' }}>
                                  <Box sx={{ height: '100%', width: `${usedPct}%`, bgcolor: usedPct > 85 ? 'error.main' : usedPct > 60 ? 'warning.main' : 'success.main', transition: 'width 0.3s' }} />
                                </Box>
                                <Typography variant="caption" sx={{ fontSize: '0.6rem', opacity: 0.6, whiteSpace: 'nowrap' }}>
                                  {s.avail ? `${(s.avail / 1073741824).toFixed(1)} GB` : ''}
                                </Typography>
                              </Box>
                            </Box>
                          </MenuItem>
                        )
                      })}
                    </Select>
                    {migStorageHelper}
                  </FormControl>
                  <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 110px', gap: 1 }}>
                    <FormControl fullWidth size="small" disabled={!migTargetNode || migBridges.length === 0}>
                      <InputLabel>{t('inventoryPage.esxiMigration.networkBridge')}</InputLabel>
                      <Select
                        value={migNetworkBridge}
                        onChange={e => setMigNetworkBridge(e.target.value)}
                        label={t('inventoryPage.esxiMigration.networkBridge')}
                        renderValue={(val) => {
                          const b = migBridges.find((b: any) => b.iface === val)
                          if (!b) return ''
                          return (
                            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                              <i className="ri-router-line" style={{ fontSize: 14, opacity: 0.7 }} />
                              <Typography variant="body2" sx={{ fontWeight: 500 }}>{b.iface}</Typography>
                              {b.comments && <Typography variant="caption" sx={{ opacity: 0.5 }}>({b.comments})</Typography>}
                            </Box>
                          )
                        }}
                      >
                        {migBridges.map((b: any) => (
                          <MenuItem key={b.iface} value={b.iface}>
                            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%' }}>
                              <i className="ri-router-line" style={{ fontSize: 14, opacity: 0.7 }} />
                              <Typography variant="body2" sx={{ fontWeight: 500 }}>{b.iface}</Typography>
                              {b.comments && <Typography variant="caption" sx={{ opacity: 0.5 }}>({b.comments})</Typography>}
                              {b.cidr && <Typography variant="caption" sx={{ opacity: 0.5, ml: 'auto' }}>{b.cidr}</Typography>}
                            </Box>
                          </MenuItem>
                        ))}
                      </Select>
                    </FormControl>
                    <TextField
                      size="small"
                      type="number"
                      label={t('inventoryPage.esxiMigration.vlanTag')}
                      placeholder={t('inventoryPage.esxiMigration.vlanTagPlaceholder')}
                      value={canEditVlan ? migVlanTag : ''}
                      disabled={!canEditVlan}
                      onChange={e => setMigVlanTag(e.target.value.replaceAll(/[^0-9]/g, ''))}
                      slotProps={{ htmlInput: { min: 1, max: 4094, inputMode: 'numeric' } }}
                      error={migVlanTag !== '' && (Number(migVlanTag) < 1 || Number(migVlanTag) > 4094)}
                      helperText={!canEditVlan ? t('hardware.nicVlanPermissionRequired') : migVlanTag !== '' && (Number(migVlanTag) < 1 || Number(migVlanTag) > 4094)
                        ? t('inventoryPage.esxiMigration.vlanTagInvalid')
                        : undefined}
                    />
                  </Box>
                  <TextField
                    fullWidth
                    size="small"
                    type="number"
                    label={t('inventoryPage.esxiMigration.targetVmidOptional')}
                    placeholder={t('inventoryPage.esxiMigration.targetVmidAuto')}
                    value={migTargetVmid}
                    onChange={e => setMigTargetVmid(e.target.value)}
                    disabled={!migTargetConn}
                    slotProps={{ htmlInput: { min: 100, max: 999999999 }, input: {
                      endAdornment: migTargetVmidStatus === 'checking' ? (
                        <CircularProgress size={14} />
                      ) : migTargetVmidStatus === 'available' ? (
                        <i className="ri-checkbox-circle-fill" style={{ fontSize: 16, color: 'var(--mui-palette-success-main)' }} />
                      ) : migTargetVmidStatus === 'taken' || migTargetVmidStatus === 'invalid' ? (
                        <i className="ri-error-warning-fill" style={{ fontSize: 16, color: 'var(--mui-palette-error-main)' }} />
                      ) : undefined,
                    } }}
                    helperText={
                      migTargetVmidStatus === 'available' ? t('inventoryPage.esxiMigration.targetVmidAvailable') :
                      migTargetVmidStatus === 'taken' ? t('inventoryPage.esxiMigration.targetVmidTaken') :
                      migTargetVmidStatus === 'invalid' ? t('inventoryPage.esxiMigration.targetVmidInvalid') :
                      migTargetVmidStatus === 'checking' ? t('inventoryPage.esxiMigration.targetVmidChecking') :
                      t('inventoryPage.esxiMigration.targetVmidHelp')
                    }
                    error={migTargetVmidStatus === 'taken' || migTargetVmidStatus === 'invalid'}
                    color={migTargetVmidStatus === 'available' ? 'success' : undefined}
                  />
                  {/* What the chosen node still needs for a warm run, or that it
                      is ready: it speaks of the target, so it sits with it. */}
                  {renderWarmReadiness()}
                </Stack>
              </Box>
              </Stack>

              {/* Right column: the migration itself, type and tuning */}
              <Box sx={{ p: 2, borderRadius: 1.5, bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.02)', border: '1px solid', borderColor: 'divider' }} data-testid="migration-column-settings">
                <Typography variant="subtitle2" sx={{ mb: 1.5, color: 'text.secondary', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.5 }}>{t('inventoryPage.esxiMigration.migrationSettings')}</Typography>
                <Stack spacing={2}>
                  {/* Migration type selector — hidden for Hyper-V / Nutanix (cold only).
                      vCenter and direct ESXi both support cold + warm. */}
                  {esxiMigrateVm?.hostType !== 'hyperv' && esxiMigrateVm?.hostType !== 'nutanix' && (
                  <Box>
                    <Typography variant="subtitle2" sx={{ mb: 0.75, color: 'text.secondary', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.5 }}>
                      {t('inventoryPage.esxiMigration.migrationType')}
                    </Typography>
                    <Stack direction="row" spacing={1}>
                      {([
                        { value: 'cold' as const, icon: 'ri-shut-down-line', color: 'info.main', labelKey: 'migrationTypeCold', descKey: 'migrationTypeColdDesc' },
                        // Warm (changed block tracking, no in-transit data loss) covers direct
                        // ESXi (hostType 'vmware'), vCenter, and an XCP-ng pool in the XAPI
                        // (direct pool) mode. Every other source that reaches this selector is
                        // offline only, and the description names the source's own mechanism.
                        // A warm run needs a live source (its whole point is to copy while the
                        // guest runs); on a powered off VM the card stays visible but disabled,
                        // with the reason, and Offline is the mode to use.
                        ...(singleWarmAllowed
                          ? [{ value: 'warm' as const, icon: 'ri-flashlight-line', color: 'success.main', labelKey: 'migrationTypeWarm', descKey: esxiMigrateVm?.hostType === 'xcpng' ? 'migrationTypeWarmDescXcpng' : 'migrationTypeWarmDesc', disabled: !isSourcePoweredOn(esxiMigrateVm?.status), disabledKey: 'warmNeedsRunningVm' }]
                          : []),
                      ] as { value: 'cold' | 'warm'; icon: string; color: string; labelKey: string; descKey: string; disabled?: boolean; disabledKey?: string }[]).map(opt => (
                        <MuiTooltip key={opt.value} title={t(`inventoryPage.esxiMigration.${opt.disabled && opt.disabledKey ? opt.disabledKey : opt.descKey}`)} arrow placement="top">
                          <Box
                            onClick={() => { if (!opt.disabled) setMigType(opt.value) }}
                            aria-disabled={opt.disabled || undefined}
                            sx={{
                              flex: 1, py: 1, px: 1.5, borderRadius: 1.5, border: '2px solid', cursor: opt.disabled ? 'not-allowed' : 'pointer', transition: 'all 0.15s',
                              opacity: opt.disabled ? 0.45 : 1,
                              borderColor: migType === opt.value ? `${opt.color}` : 'divider',
                              bgcolor: migType === opt.value ? (theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.02)') : 'transparent',
                              '&:hover': { borderColor: opt.disabled ? 'divider' : `${opt.color}` },
                              display: 'flex', alignItems: 'center', gap: 1, justifyContent: 'center',
                            }}
                          >
                            <i className={opt.icon} style={{ fontSize: 16, color: migType === opt.value ? theme.palette[opt.color.split('.')[0] as 'info' | 'success' | 'warning'].main : undefined, opacity: migType === opt.value ? 1 : 0.6 }} />
                            <Typography variant="body2" sx={{ fontWeight: migType === opt.value ? 700 : 500, fontSize: 12 }} noWrap>
                              {t(`inventoryPage.esxiMigration.${opt.labelKey}`)}
                            </Typography>
                          </Box>
                        </MuiTooltip>
                      ))}
                    </Stack>
                  </Box>
                  )}

                  {/* Transfer method is auto-detected by the backend (SSHFS when ESXi SSH is
                      available, HTTPS otherwise). No user-facing selector — the choice is an
                      implementation detail and was confusing in practice. */}

                  {/* vSAN source: only the file-based modes are blocked. Selecting Warm
                      clears the alert, because that is the way out it points to. */}
                  {vsanBlocksSelectedType && (
                    <Alert severity="error" sx={{ fontSize: 12 }} icon={<i className="ri-error-warning-line" style={{ fontSize: 18 }} />}>
                      {t('inventoryPage.esxiMigration.vsanRequiresVcenter', { datastores: sourceVsanDatastores.join(', ') })}
                    </Alert>
                  )}

                  {/* Warm on a file-based target: the engine refuses it at planning
                      time, so say so while the storage can still be changed. */}
                  {warmStorageBlocked && (
                    <Alert severity="error" sx={{ fontSize: 12 }} icon={<i className="ri-error-warning-line" style={{ fontSize: 18 }} />}>
                      {t('inventoryPage.esxiMigration.warmRequiresBlockStorage', { storage: migTargetStorage, type: migTargetStorageType ?? '' })}
                    </Alert>
                  )}

                  {/* Windows guest note, only shown for Warm mode on direct ESXi.
                      Direct-ESXi Cold is auto-routed through virt-v2v (see api route),
                      which injects the VirtIO drivers + guest tools during conversion,
                      so no manual install is needed on that path. Warm stays on the
                      in-house fast path without injection, hence the reminder. */}
                  {!vsanBlocksSelectedType && esxiMigrateVm?.hostType !== 'vcenter' && esxiMigrateVm?.hostType !== 'hyperv' && esxiMigrateVm?.hostType !== 'nutanix' && !!esxiMigrateVm?.guestOS?.toLowerCase().includes('win') && migType === 'warm' && (
                    <Alert severity="info" sx={{ fontSize: 12 }} icon={<i className="ri-windows-line" style={{ fontSize: 18 }} />}>
                      {t('inventoryPage.esxiMigration.windowsVirtioNote')}
                    </Alert>
                  )}


                  {/* Warm target too small: the engine refuses it at planning time (disks'
                      capacity plus a 10 % margin, like the cold engine), so say so while the
                      storage can still be changed, with the two figures that matter. */}
                  {/* Outside the installed VDDK's matrix but above the absolute floor:
                      it may well work, so it warns instead of blocking. */}
                  {migType === 'warm' && warmPreflightCurrent?.source?.warning && (
                    <Alert severity="warning" sx={{ fontSize: 12 }} icon={<i className="ri-error-warning-line" style={{ fontSize: 18 }} />}>
                      {t('inventoryPage.esxiMigration.warmSourceOutsideMatrix', {
                        version: warmPreflightCurrent.source.sourceVersion,
                        min: warmPreflightCurrent.source.minVersion,
                      })}
                    </Alert>
                  )}
                  {migType === 'warm' && warmSpaceShort && (
                    <Alert severity="error" sx={{ fontSize: 12 }} icon={<i className="ri-hard-drive-2-line" style={{ fontSize: 18 }} />}>
                      {warmSpaceShort.error
                        ? t('inventoryPage.esxiMigration.warmStorageCheckFailed', { storage: warmSpaceShort.storage, error: warmSpaceShort.error })
                        : t('inventoryPage.esxiMigration.warmStorageInsufficient', {
                            storage: warmSpaceShort.storage,
                            available: (warmSpaceShort.availableBytes / 1073741824).toFixed(1),
                            required: (warmSpaceShort.requiredBytes / 1073741824).toFixed(1),
                          })}
                    </Alert>
                  )}

                  {/* CBT-fallback warning: the source VM cannot use CBT (pre-existing
                      snapshot / old hardware version / independent or multi-writer disk),
                      so warm falls back to the checksum block-diff, which shuts the
                      source DOWN at the start of the copy. Warning only — never blocks
                      the launch (the fallback is lossless, just not low-downtime). */}
                  {migType === 'warm' && warmCbtFallbackCause && (
                    <Alert severity="warning" sx={{ fontSize: 12, '& .MuiAlert-message': { width: '100%' } }} icon={<i className="ri-error-warning-line" style={{ fontSize: 18 }} />}>
                      <Typography variant="body2" sx={{ fontWeight: 600, mb: 0.5 }}>
                        {t('inventoryPage.esxiMigration.warmCbtFallbackTitle')}
                      </Typography>
                      <Typography variant="body2" sx={{ mb: 0.5 }}>
                        {t(`inventoryPage.esxiMigration.warmCbtFallbackReason${warmCbtFallbackCause}`)}
                      </Typography>
                      <Typography variant="body2">
                        {t('inventoryPage.esxiMigration.warmCbtFallbackDowntime')}
                      </Typography>
                      {warmCbtFallbackCause === 'Snapshot' && (
                        <Typography variant="caption" sx={{ opacity: 0.8, display: 'block', mt: 0.5 }}>
                          {t('inventoryPage.esxiMigration.warmCbtFallbackSnapshotHint')}
                        </Typography>
                      )}
                    </Alert>
                  )}

                  {/* sshfs not installed warning */}
                  {esxiMigrateVm?.hostType !== 'vcenter' && esxiMigrateVm?.hostType !== 'hyperv' && esxiMigrateVm?.hostType !== 'nutanix' && migSshfsAvailable === false && (migTransferMode === 'sshfs' || migType === 'sshfs_boot') && (
                    <Alert severity="warning" sx={{ fontSize: 12 }} icon={<i className="ri-folder-shared-line" style={{ fontSize: 18 }} />}>
                      {t('inventoryPage.esxiMigration.sshfsNotInstalled')}
                    </Alert>
                  )}


                  {/*
                    v2v dependency checklist — shown for vCenter/Hyper-V/Nutanix sources,
                    and also for direct-ESXi Windows guests in Cold mode (the API route
                    auto-routes them through virt-v2v for automatic driver injection, so
                    the same apt packages are needed on the target node).
                    Every required apt package that the v2v pipeline shells out to at
                    some phase gets its own line with a green ✓ or red ✗. The Install
                    button is a single action that apt-installs the whole bundle
                    (installV2vPackages on the backend), so we show it whenever ANY
                    required dep is missing. The Start Migration button in the footer
                    is gated on the same condition via the isV2vDepsSatisfied derived
                    below — deps missing -> button disabled.
                  */}
                  {(() => {
                    const isV2vVcenter = (esxiMigrateVm?.hostType === 'vcenter' && migType !== 'warm') || esxiMigrateVm?.hostType === 'hyperv' || esxiMigrateVm?.hostType === 'nutanix'
                    const isWindowsGuest = !!esxiMigrateVm?.guestOS?.toLowerCase().includes('win')
                    const isDirectEsxiWinCold = !isV2vVcenter && isWindowsGuest && migType === 'cold' && !coldSkipsV2v
                    return (isV2vVcenter || isDirectEsxiWinCold) && !coldSkipsV2v && vcenterPreflight?.checked
                  })() && vcenterPreflight && (() => {
                    const isWindowsGuest = !!esxiMigrateVm?.guestOS?.toLowerCase().includes('win')
                    // Describe the scope of the preflight check so the user understands
                    // that the dep status is aggregated across ALL nodes the batch
                    // could land on when Auto is selected, not just a single node.
                    const isAuto = migTargetNode === '__auto__'
                    const checkedNodes = isAuto
                      ? migNodeOptions.filter((o: any) => o.connId === migTargetConn && o.status === 'online').length
                      : 1
                    // Split the dep list into "apt-installable" (what the Install button
                    // covers) and "manual" (virtio-win — a proprietary Red Hat ISO not
                    // packaged in Debian repos, the user must fetch it themselves). The
                    // button only handles the apt-installable bucket; virtio-win gets
                    // its own instruction block with the copy-pasteable curl command.
                    const aptChecklist = [
                      { label: 'virt-v2v', installed: vcenterPreflight.virtV2vInstalled, required: true, note: 'VM OS conversion + driver injection' },
                      { label: 'nbdkit', installed: vcenterPreflight.nbdkitInstalled, required: true, note: 'needed by virt-v2v -i disk on vSAN VMs' },
                      { label: 'libnbd-bin (nbdcopy)', installed: vcenterPreflight.nbdcopyInstalled, required: true, note: 'virt-v2v disk copy step' },
                      { label: 'guestfs-tools (rhsrvany)', installed: vcenterPreflight.guestfsToolsInstalled, required: true, note: 'Windows firstboot scripts' },
                      { label: 'ovmf', installed: vcenterPreflight.ovmfInstalled, required: true, note: 'UEFI firmware for output metadata' },
                      { label: 'ntfs-3g system-compression plugin', installed: vcenterPreflight.ntfsCompressionPluginInstalled, required: true, note: 'Windows guests installed with Compact OS' },
                    ]
                    const virtioWinMissing = !vcenterPreflight.virtioWinInstalled
                    const virtioWinRequired = isWindowsGuest
                    const missingApt = aptChecklist.some(d => !d.installed)
                    const allAptOk = !missingApt
                    const allOk = allAptOk && (!virtioWinRequired || !virtioWinMissing)
                    // All there: one line of the checks panel below.
                    if (allOk) return null
                    // Build the full checklist for display (apt + virtio-win info line).
                    const checklist: { label: string; installed: boolean; required: boolean; note?: string; manual?: boolean }[] = [
                      ...aptChecklist,
                      { label: 'virtio-win ISO', installed: vcenterPreflight.virtioWinInstalled, required: virtioWinRequired, note: virtioWinRequired ? 'Windows guest drivers — MANUAL install' : 'Windows guest drivers (not needed for Linux VMs)', manual: true },
                    ]
                    return (
                      <>
                      {installErrorAlert}
                      {missingApt && <Alert
                        severity="warning"
                        sx={{ fontSize: 12, '& .MuiAlert-message': { width: '100%' } }}
                        icon={<i className="ri-tools-line" style={{ fontSize: 18 }} />}
                      >
                        <Typography variant="body2" sx={{ fontWeight: 600, mb: 0.5 }}>
                          {isAuto
                            ? `At least one node in the cluster is missing required migration tools (checked ${checkedNodes} online nodes)`
                            : 'Target node is missing required migration tools'}
                        </Typography>
                        <Box component="ul" sx={{ m: 0, pl: 2, mb: 1 }}>
                          {checklist.map(dep => (
                            <Box
                              component="li"
                              key={dep.label}
                              sx={{
                                listStyle: 'none',
                                display: 'flex',
                                alignItems: 'center',
                                gap: 1,
                                fontSize: 11,
                                py: 0.25,
                                opacity: dep.required ? 1 : 0.7,
                              }}
                            >
                              {dep.installed ? (
                                <i className="ri-checkbox-circle-fill" style={{ fontSize: 14, color: '#2e7d32' }} />
                              ) : (
                                <i className="ri-close-circle-fill" style={{ fontSize: 14, color: dep.required ? '#d32f2f' : '#ed6c02' }} />
                              )}
                              <span><strong>{dep.label}</strong>{dep.note ? <span style={{ opacity: 0.6 }}> — {dep.note}</span> : null}{!dep.required ? <span style={{ opacity: 0.6 }}> (optional)</span> : null}</span>
                            </Box>
                          ))}
                        </Box>
                        <Button
                          size="small"
                          color="warning"
                          variant="contained"
                          disabled={vcenterPreflight.installing}
                          startIcon={vcenterPreflight.installing ? <CircularProgress size={14} color="inherit" /> : <i className="ri-download-line" />}
                          onClick={async () => {
                            // Install target = every online node of the cluster when Auto
                            // is selected, otherwise just the single chosen node. apt-get
                            // is idempotent so re-installing on nodes that already have
                            // the deps is a no-op.
                            const installNodes = migTargetNode === '__auto__'
                              ? migNodeOptions.filter((o: any) => o.connId === migTargetConn && o.status === 'online').map((o: any) => o.node)
                              : [migTargetNode]
                            await runV2vInstall(installNodes)
                          }}
                          sx={{ textTransform: 'none', fontSize: 11, whiteSpace: 'nowrap' }}
                        >
                          {vcenterPreflight.installing
                            ? (migTargetNode === '__auto__' ? `Installing on ${migNodeOptions.filter((o: any) => o.connId === migTargetConn && o.status === 'online').length} nodes…` : 'Installing on target node…')
                            : 'Install missing packages'}
                        </Button>
                      </Alert>}
                      {/* Manual virtio-win instruction block. We hide it entirely
                          for Linux guests (isWindowsGuest is derived from the VM's
                          Guest OS string that vSphere/the hypervisor returned) so
                          the modal doesn't show irrelevant instructions for a VM
                          the user is migrating as Linux. For Windows guests we
                          surface the copy-paste command because the ISO is a
                          proprietary Red Hat ISO (not in Debian repos) that we
                          intentionally don't auto-fetch. Informational only, the
                          Start Migration button is not blocked on this. */}
                      {virtioWinMissing && virtioWinRequired && (
                        <Alert severity="info" sx={{ fontSize: 11, mt: 1, '& .MuiAlert-message': { width: '100%' } }} icon={<i className="ri-windows-line" style={{ fontSize: 18 }} />}>
                          <Typography variant="body2" sx={{ fontWeight: 600, mb: 0.5 }}>
                            virtio-win ISO (Windows guest detected)
                          </Typography>
                          <Typography variant="body2" sx={{ mb: 1, fontSize: 11 }}>
                            Windows VirtIO drivers (storage + network) required for VM to boot after conversion.
                          </Typography>
                          {virtioWinProgress ? (
                            <Box>
                              <Box sx={{ display: 'flex', justifyContent: 'space-between', mb: 0.5 }}>
                                <Typography variant="caption" sx={{ fontSize: 10 }}>
                                  Downloading virtio-win.iso… {(virtioWinProgress.sizeBytes / 1048576).toFixed(0)} MB
                                </Typography>
                                <Typography variant="caption" sx={{ fontWeight: 700, fontSize: 10 }}>
                                  {virtioWinProgress.percent}%
                                </Typography>
                              </Box>
                              <LinearProgress variant="determinate" value={virtioWinProgress.percent} sx={{ height: 6, borderRadius: 1 }} />
                            </Box>
                          ) : (
                            <Button
                              size="small"
                              variant="contained"
                              startIcon={<i className="ri-download-2-line" />}
                              onClick={startVirtioWinDownload}
                              sx={{ textTransform: 'none', fontSize: 11 }}
                            >
                              Download virtio-win ISO (~700 MB)
                            </Button>
                          )}
                        </Alert>
                      )}
                      </>
                    )
                  })()}

                  {(migType !== 'warm' || !isVmwareSource) && <MigrationChecksPanel rows={[v2vToolsRow, coldSourceRow(t, coldSourceCurrent, migTargetNode), guestSpace]} />}

                  {migType === 'cold' && (esxiMigrateVm?.hostType === 'vcenter' || esxiMigrateVm?.hostType === 'hyperv' || esxiMigrateVm?.hostType === 'nutanix' || esxiMigrateVm?.hostType === 'vmware')
                    && vcenterPreflight?.checked && !coldSkipsV2v && renderColdUnsupportedWindows(esxiMigrateVm?.guestOS)}

                  {/* Defensive: when virt-v2v is required but preflight returned no
                      tempStorages at all (degenerate node layout where even /tmp has
                      <1 GiB free), surface the cause explicitly instead of leaving the
                      Migrate button silently disabled. The backend already synthesizes
                      /tmp as a fallback when it lives on /, so reaching this branch
                      means the target node genuinely has no qualifying mount. */}
                  {(() => {
                    const isV2vVcenter = (esxiMigrateVm?.hostType === 'vcenter' && migType !== 'warm') || esxiMigrateVm?.hostType === 'hyperv' || esxiMigrateVm?.hostType === 'nutanix'
                    const isWindowsGuest = !!esxiMigrateVm?.guestOS?.toLowerCase().includes('win')
                    const isDirectEsxiWinCold = !isV2vVcenter && isWindowsGuest && migType === 'cold' && !coldSkipsV2v
                    const needsV2vDeps = isV2vVcenter || isDirectEsxiWinCold
                    const noTempStorage = !vcenterPreflight?.tempStorages || vcenterPreflight.tempStorages.length === 0
                    if (!(needsV2vDeps && vcenterPreflight?.checked && noTempStorage)) return null
                    return (
                      <Alert severity="warning" sx={{ fontSize: 12 }} icon={<i className="ri-error-warning-line" style={{ fontSize: 18 }} />}>
                        <Typography variant="body2" sx={{ fontWeight: 600 }}>No usable temporary storage detected on the target node</Typography>
                        <Typography variant="caption" sx={{ display: 'block', mt: 0.5 }}>
                          virt-v2v needs at least 1 GiB free on a non-tmpfs mount point to stage the converted disk. Free up space on /tmp or mount a data volume on the node, then reopen this dialog to re-run the preflight.
                        </Typography>
                      </Alert>
                    )
                  })()}

                  {/* Temporary storage — used by virt-v2v for vcenter/hyperv/nutanix sources,
                      and by the direct-ESXi pipeline for SSHFS mount root + VMDK dumps + clone
                      targets. /tmp is often a tiny tmpfs on PVE; offering the selector lets the
                      user pin the multi-GB work to a real filesystem. Hidden for warm: nbdkit
                      streams from VMware straight into the target block device (only byte-sized
                      sockets/pw files touch /tmp), so the 2x-disk space requirement below would
                      be a false alarm there. */}
                  {migType !== 'warm' && vcenterPreflight?.tempStorages && vcenterPreflight.tempStorages.length > 0 && (
                    <Box>
                      <TextField
                        select
                        fullWidth
                        size="small"
                        label="Temporary Storage"
                        required
                        value={migTempStorage}
                        onChange={(e) => setMigTempStorage(e.target.value)}
                        helperText={(() => {
                          const sel = vcenterPreflight.tempStorages.find(s => s.path === migTempStorage)
                          const vmDiskBytes = esxiMigrateVm?.committed || 0
                          const requiredBytes = vmDiskBytes * 2 // source + converted
                          if (!sel) return 'Required: where the source disks are staged on the Proxmox node during the migration'
                          const availGB = (sel.availableBytes / 1073741824).toFixed(1)
                          const reqGB = (requiredBytes / 1073741824).toFixed(1)
                          if (sel.availableBytes < requiredBytes) return `Insufficient space: ${availGB} GB available, ~${reqGB} GB required`
                          return `${availGB} GB available (${sel.filesystem})`
                        })()}
                        error={(() => {
                          const sel = vcenterPreflight.tempStorages.find(s => s.path === migTempStorage)
                          const vmDiskBytes = esxiMigrateVm?.committed || 0
                          return sel ? sel.availableBytes < vmDiskBytes * 2 : !migTempStorage
                        })()}
                      >
                        {vcenterPreflight.tempStorages.map(s => {
                          const usedPct = Math.round(((s.totalBytes - s.availableBytes) / s.totalBytes) * 100)
                          const availGB = (s.availableBytes / 1073741824).toFixed(1)
                          const totalGB = (s.totalBytes / 1073741824).toFixed(1)
                          return (
                            <MenuItem key={s.path} value={s.path}>
                              <Box sx={{ width: '100%' }}>
                                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
                                  <i className="ri-hard-drive-2-line" style={{ fontSize: 14, opacity: 0.5 }} />
                                  <Typography variant="body2" sx={{ fontFamily: '"JetBrains Mono", monospace', fontSize: 12 }}>{s.path}</Typography>
                                  <Typography variant="caption" sx={{ ml: 'auto', opacity: 0.6 }}>
                                    {availGB} / {totalGB} GB free
                                  </Typography>
                                </Box>
                                <LinearProgress
                                  variant="determinate"
                                  value={usedPct}
                                  sx={{
                                    height: 4,
                                    borderRadius: 2,
                                    bgcolor: 'action.hover',
                                    '& .MuiLinearProgress-bar': {
                                      bgcolor: usedPct > 90 ? 'error.main' : usedPct > 70 ? 'warning.main' : 'success.main',
                                      borderRadius: 2,
                                    }
                                  }}
                                />
                              </Box>
                            </MenuItem>
                          )
                        })}
                      </TextField>
                    </Box>
                  )}

                  {/* virt-v2v root filesystem override (#738). virt-v2v prompts for
                      a root when guest inspection finds several bootable roots; the
                      pipeline already retries by dropping btrfs/snapper snapshot
                      subvolumes, so only a genuine multi-boot guest needs the exact
                      root device here, copied from the failed job's log. Same
                      visibility as the Temporary Storage select above. */}
                  {migType !== 'warm' && vcenterPreflight?.tempStorages && vcenterPreflight.tempStorages.length > 0 && (
                    <TextField
                      fullWidth
                      size="small"
                      label={t('inventoryPage.esxiMigration.v2vRoot')}
                      placeholder={t('inventoryPage.esxiMigration.v2vRootPlaceholder')}
                      value={migV2vRoot}
                      onChange={e => setMigV2vRoot(e.target.value)}
                      helperText={t('inventoryPage.esxiMigration.v2vRootHelp')}
                    />
                  )}

                  {renderNfcConcurrencyField(esxiMigrateVm?.hostType === 'vcenter')}

                  {/* Disk paths for Hyper-V */}
                  {esxiMigrateVm?.hostType === 'hyperv' && (
                    <Box>
                      <Typography variant="caption" sx={{ fontWeight: 600, mb: 0.5, display: 'block' }}>VHDX Disks</Typography>
                      {esxiMigrateVm.diskPaths && esxiMigrateVm.diskPaths.length > 0 ? (
                        <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5 }}>
                          {esxiMigrateVm.diskPaths.map((disk: string, diskIdx: number) => {
                            const fileName = disk.split('\\').pop() || disk.split('/').pop() || disk
                            const mountPath = esxiMigrateVm.diskMountPaths?.[diskIdx] || `/mnt/hyperv/${fileName}`
                            return (
                              <Box key={disk} sx={{ display: 'flex', alignItems: 'center', gap: 1, p: 0.75, borderRadius: 1, bgcolor: 'action.hover' }}>
                                <i className="ri-checkbox-circle-fill" style={{ fontSize: 16, color: theme.palette.success.main }} />
                                <Box sx={{ flex: 1, minWidth: 0 }}>
                                  <Typography variant="body2" sx={{ fontFamily: '"JetBrains Mono", monospace', fontSize: 11, wordBreak: 'break-all' }}>
                                    {mountPath}
                                  </Typography>
                                  <Typography variant="caption" sx={{ opacity: 0.4, fontSize: 10 }}>
                                    {disk}
                                  </Typography>
                                </Box>
                              </Box>
                            )
                          })}
                          <Typography variant="caption" sx={{ opacity: 0.5, mt: 0.25 }}>
                            SMB share will be mounted automatically during migration
                          </Typography>
                        </Box>
                      ) : (
                        <TextField
                          fullWidth
                          size="small"
                          label="VHDX Disk Paths"
                          value={migDiskPaths}
                          onChange={(e: React.ChangeEvent<HTMLInputElement>) => setMigDiskPaths(e.target.value)}
                          multiline
                          rows={3}
                          placeholder={"/mnt/hyperv/vm-disk1.vhdx"}
                          helperText="One path per line. SMB share will be mounted automatically."
                          slotProps={{ input: { sx: { fontFamily: '"JetBrains Mono", monospace', fontSize: '0.8rem' } } }}
                        />
                      )}
                    </Box>
                  )}

                  {/* VMware sources pick the CPU model in the review step (#317), next to the node's own list. */}
                  {!isVmwareSource && renderCpuTypeBlock([])}

                  <FormControlLabel
                    control={<Switch size="small" checked={migStartAfter} onChange={(_, v) => setMigStartAfter(v)} />}
                    label={<Typography variant="body2">{t('inventoryPage.esxiMigration.startAfterMigration')}</Typography>}
                  />

                  {/* Disk profile of the target disks (ui#1331), every source. */}
                  <DiskProfileField value={migDiskProfile} onChange={setMigDiskProfile} />

                  {/* Post-migration qcow2 conversion (#595) — thick LVM targets only */}
                  {renderAutomaticCutoverSwitch()}
                  {renderConvertGuestSwitch(esxiMigrateVm?.hostType, migWindowsGuest)}
                  {renderConvertGuestReadiness()}
                  {renderDowntimeBudgetField()}
                  {renderSyncIntervalField()}
                  {renderCopyRateFields(false)}
                  {renderZeroRateLimitField()}
                  {renderCopyVmkSelect()}
                  {renderIntegrityNote(esxiMigrateVm?.hostType)}
                  {renderQcow2ConvertSwitch()}
                </Stack>
              </Box>
              </Box>

              {/* SSH warning — not needed for vCenter (virt-v2v handles connection) */}
              {esxiMigrateVm?.hostType !== 'vcenter' && esxiMigrateVm?.hostType !== 'hyperv' && esxiMigrateVm?.hostType !== 'nutanix' && migTargetConn && (() => {
                const selectedConn = migPveConnections.find((c: any) => c.id === migTargetConn)
                return selectedConn && !selectedConn.sshEnabled ? (
                  <Alert severity="warning" sx={{ fontSize: 12 }} icon={<i className="ri-ssh-line" style={{ fontSize: 18 }} />}>
                    {t('inventoryPage.esxiMigration.sshRequired')}
                  </Alert>
                ) : null
              })()}

              {/* Cold-on-running warning: Offline migration requires the VM to be off.
                  We ask the user to power it down first instead of auto-powering off,
                  which surprises users whose VM wasn't actually ready for shutdown. */}
              {migType === 'warm' && !isSourcePoweredOn(esxiMigrateVm?.status) && (
                <Alert severity="error" sx={{ fontSize: 12 }} icon={<i className="ri-alert-line" style={{ fontSize: 18 }} />}>
                  {t('inventoryPage.esxiMigration.warmNeedsRunningVm')}
                </Alert>
              )}

              {migType === 'cold' && (esxiMigrateVm?.status === 'running' || esxiMigrateVm?.status === 'poweredOn') && (
                <Alert severity="warning" sx={{ fontSize: 12 }} icon={<i className="ri-alert-line" style={{ fontSize: 18 }} />}>
                  Offline migration requires the source VM to be powered off. Please stop{' '}
                  <strong>{esxiMigrateVm.name || esxiMigrateVm.vmid}</strong> before starting the migration
                  {singleWarmAllowed ? ', or switch to Warm migration.' : '.'}
                </Alert>
              )}

              {/* Info banner. An offline migration only reminds to power the VM off: nothing to say once it is. */}
              {showMigrationInfo && <Box data-testid="mig-info-banner" sx={{ p: 1.5, borderRadius: 1, bgcolor: theme.palette.mode === 'dark' ? 'rgba(var(--mui-palette-primary-mainChannel) / 0.08)' : 'rgba(var(--mui-palette-primary-mainChannel) / 0.06)', border: '1px solid', borderColor: 'primary.main', borderOpacity: 0.2, display: 'flex', alignItems: 'center', gap: 1 }}>
                <i className="ri-information-line" style={{ fontSize: 18, color: theme.palette.primary.main }} />
                <Typography variant="caption" color="primary">
                  {migrationInfoText()}
                </Typography>
              </Box>}
            </Stack>
          )}

          {/* Step 2 (#317, VMware sources): review and customize the target VM */}
          {esxiMigrateVm && !migJobId && migStep === 'review' && (
            <MigrationReviewStep
              source={sourceVmDetail}
              sourceLoading={sourceDatastoresLoading}
              sourceName={esxiMigrateVm.name}
              targetConnId={migTargetConn}
              targetNode={migTargetNode === '__auto__' ? (migNodeOptions.find((o: any) => o.connId === migTargetConn)?.node || '') : migTargetNode}
              defaultBridge={migNetworkBridge}
              canEditVlan={canEditVlan}
              cpuType={migCpuType}
              onCpuTypeChange={setMigCpuType}
              hardware={migHardware}
              onHardwareChange={setMigHardware}
              disks={migDisks}
              onDisksChange={setMigDisks}
              storages={migStorages}
              belowDisks={(
                <>
                  {/* Warm on a file-based storage, per kept disk (the step-1 storage is checked by warmStorageBlocked). */}
                  {warmBlockedDisks.length > 0 && (
                    <Alert severity="error" sx={{ fontSize: 12 }} icon={<i className="ri-error-warning-line" style={{ fontSize: 18 }} />} data-testid="review-disks-warm-blocked">
                      {t('inventoryPage.esxiMigration.reviewDiskWarmFileStorage', {
                        items: warmBlockedDisks.map(d => t('inventoryPage.esxiMigration.reviewDiskOnStorage', { disk: d.label, storage: d.storage, type: d.type })).join(', '),
                      })}
                    </Alert>
                  )}
                  {/* Free space per storage, the committed size apportioned to the kept disks. */}
                  {migType === 'warm' && reviewSpacePending && (
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }} data-testid="review-disks-space-pending">
                      <CircularProgress size={12} />
                      <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('inventoryPage.esxiMigration.reviewDiskSpaceChecking')}</Typography>
                    </Box>
                  )}
                  {migType === 'warm' && reviewSpaceShort.map(space => (
                    <Alert key={space.storage} severity="error" sx={{ fontSize: 12 }} icon={<i className="ri-hard-drive-2-line" style={{ fontSize: 18 }} />} data-testid="review-disks-space-short">
                      {space.error
                        ? t('inventoryPage.esxiMigration.warmStorageCheckFailed', { storage: space.storage, error: space.error })
                        : t('inventoryPage.esxiMigration.warmStorageInsufficient', {
                            storage: space.storage,
                            available: (space.availableBytes / 1073741824).toFixed(1),
                            required: (space.requiredBytes / 1073741824).toFixed(1),
                          })}
                    </Alert>
                  ))}
                  {/* Thick LVM controls follow the kept disks here, so they appear the moment a disk lands on an lvm storage. */}
                  {renderZeroRateLimitField()}
                  {renderQcow2ConvertSwitch()}
                </>
              )}
              nics={migNics}
              diskProfile={migDiskProfile}
              onNicsChange={setMigNics}
              busChoice={migType === 'warm' ? { convertGuest: migConvertGuest } : undefined}
              cpuNotes={renderCpuLevelNotes(singleEl10Names)}
              efiKeys={sourceVmDetail?.firmware === 'efi' ? { value: migEfiPreEnrolledKeys, onChange: setMigEfiPreEnrolledKeys } : undefined}
            />
          )}

          {/* Migration in progress / completed / failed */}
          {esxiMigrateVm && migJobId && migJob && (
            <MigrationLiveColumns
              sessionKey={String(migJobId)}
              jobs={singleLiveJobs}
              targetConnectionId={migJob.targetConnectionId || migTargetConn || undefined}
              nodeOptions={migNodeOptions as any[]}
              active={!!esxiMigrateVm}
            >
            <Stack spacing={2} sx={{ mt: 1 }}>
              {/* Migration visual: VMware → Proxmox */}
              <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 2, py: 2 }}>
                {/* VMware logo */}
                <Box sx={{
                  width: 56, height: 56, borderRadius: 2, display: 'flex', alignItems: 'center', justifyContent: 'center',
                  bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.04)',
                  border: '2px solid', borderColor: migJob.status === 'completed' ? 'success.main' : migJob.status === 'failed' ? 'error.main' : 'divider',
                  transition: 'border-color 0.3s',
                }}>
                  {esxiMigrateVm?.hostType === 'hyperv'
                    ? <img src="/images/hyperv-logo.svg" alt="" width={28} height={28} style={{ opacity: migJob.status === 'completed' ? 0.4 : 1 }} />
                    : <img src={esxiMigrateVm?.hostType === 'nutanix' ? '/images/nutanix-logo.svg' : esxiMigrateVm?.hostType === 'hyperv' ? '/images/hyperv-logo.svg' : esxiMigrateVm?.hostType === 'xcpng' ? '/images/xcpng-logo.svg' : '/images/esxi-logo.svg'} alt={esxiMigrateVm?.hostType === 'xcpng' ? 'XCP-ng' : 'VMware'} width={28} height={28} style={{ opacity: migJob.status === 'completed' ? 0.4 : 1 }} />
                  }
                </Box>

                {/* Animated flow with tooltip */}
                <MuiTooltip
                  arrow
                  placement="top"
                  title={
                    !['completed', 'failed', 'cancelled'].includes(migJob.status) && migJob.transferSpeed
                      ? `${migJob.transferSpeed}${migJob.bytesTransferred ? ` — ${(Number(migJob.bytesTransferred) / 1073741824).toFixed(1)} GB / ${migJob.totalBytes ? (Number(migJob.totalBytes) / 1073741824).toFixed(1) : '?'} GB` : ''}`
                      : migJob.status === 'completed' ? t('inventoryPage.esxiMigration.completed')
                      : migJob.status === 'failed' ? (migJob.error || t('inventoryPage.esxiMigration.failed'))
                      : migJob.currentStep?.replaceAll("_", ' ') || ''
                  }
                >
                <Box sx={{ flex: 1, maxWidth: 180, position: 'relative', height: 20, display: 'flex', alignItems: 'center', cursor: 'default' }}>
                  {/* Track line */}
                  <Box sx={{ position: 'absolute', inset: 0, top: '50%', height: 2, transform: 'translateY(-50%)', bgcolor: 'divider', borderRadius: 1 }} />
                  {/* Animated dots (only when transferring) */}
                  {!['completed', 'failed', 'cancelled'].includes(migJob.status) ? (
                    <>
                      {[0, 1, 2, 3, 4].map(idx => (
                        <Box key={idx} sx={{
                          position: 'absolute', width: 6, height: 6, borderRadius: '50%',
                          bgcolor: 'primary.main',
                          animation: 'migFlow 2s ease-in-out infinite',
                          animationDelay: `${idx * 0.35}s`,
                          opacity: 0,
                          '@keyframes migFlow': {
                            '0%': { left: '0%', opacity: 0, transform: 'scale(0.5)' },
                            '15%': { opacity: 1, transform: 'scale(1)' },
                            '85%': { opacity: 1, transform: 'scale(1)' },
                            '100%': { left: '100%', opacity: 0, transform: 'scale(0.5)' },
                          },
                        }} />
                      ))}
                    </>
                  ) : migJob.status === 'completed' ? (
                    <Box sx={{ position: 'absolute', inset: 0, top: '50%', height: 2, transform: 'translateY(-50%)', bgcolor: 'success.main', borderRadius: 1 }} />
                  ) : migJob.status === 'failed' ? (
                    <Box sx={{
                      position: 'absolute', left: '50%', top: '50%', transform: 'translate(-50%, -50%)',
                      color: 'error.main', fontSize: 18, lineHeight: 1,
                    }}>
                      <i className="ri-close-circle-fill" />
                    </Box>
                  ) : null}
                </Box>
                </MuiTooltip>

                {/* Proxmox logo */}
                <Box sx={{
                  width: 56, height: 56, borderRadius: 2, display: 'flex', alignItems: 'center', justifyContent: 'center',
                  bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.04)',
                  border: '2px solid',
                  borderColor: migJob.status === 'completed' ? 'success.main' : migJob.status === 'failed' ? 'error.main' : 'divider',
                  transition: 'border-color 0.3s',
                }}>
                  <img
                    src={theme.palette.mode === 'dark' ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'}
                    alt="Proxmox" width={28} height={28}
                    style={{ opacity: migJob.status === 'completed' ? 1 : 0.6, transition: 'opacity 0.3s' }}
                  />
                </Box>
              </Box>

              {/* Status chip */}
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
                {migJob.status === 'completed' && <Chip size="small" label={t('inventoryPage.esxiMigration.completed')} color="success" sx={{ fontWeight: 600 }} />}
                {migJob.status === 'failed' && <Chip size="small" label={t('inventoryPage.esxiMigration.failed')} color="error" sx={{ fontWeight: 600 }} />}
                {migJob.status === 'cancelled' && <Chip size="small" label={t('inventoryPage.esxiMigration.cancelled')} color="warning" sx={{ fontWeight: 600 }} />}
                {!['completed', 'failed', 'cancelled'].includes(migJob.status) && (
                  <Chip
                    size="small"
                    label={(() => { const label = statusChipLabelKey(migJob, 'dialog'); return isWaitDisplayKey(label) ? t(label) : label })()}
                    color="primary"
                    sx={{ fontWeight: 600 }}
                  />
                )}
                {migJob.targetVmid && <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('inventoryPage.esxiMigration.targetVmid')}: {migJob.targetVmid}</Typography>}
              </Box>

              {/* Progress bar */}
              {!['completed', 'failed', 'cancelled'].includes(migJob.status) && (
                <Box>
                  <Box sx={{ display: 'flex', justifyContent: 'space-between', mb: 0.5 }}>
                    <Typography variant="caption" sx={{ color: 'text.secondary' }}>{t('inventoryPage.esxiMigration.progress')}</Typography>
                    <Typography variant="caption" sx={{ fontWeight: 700 }}>{migJob.progress || 0}%</Typography>
                  </Box>
                  <LinearProgress variant="determinate" value={migJob.progress || 0} sx={{ height: 6, borderRadius: 3 }} />
                  {migJob.transferSpeed && (
                    <Box sx={{ display: 'flex', justifyContent: 'space-between', mt: 0.5 }}>
                      <Typography variant="caption" sx={{ color: 'text.secondary' }}>
                        {migJob.bytesTransferred ? `${(Number(migJob.bytesTransferred) / 1073741824).toFixed(1)} GB` : '0 GB'}
                        {migJob.totalBytes ? ` / ${(Number(migJob.totalBytes) / 1073741824).toFixed(1)} GB` : ''}
                      </Typography>
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                        <Typography variant="caption" sx={{ color: 'text.secondary' }}>{migJob.transferSpeed}</Typography>
                        {/* The copy rate cap is changed right where its effect shows. */}
                        <CopyRateButton job={migJob} variant="icon" />
                      </Box>
                    </Box>
                  )}
                </Box>
              )}

              {/* Error */}
              {migJob.status === 'failed' && migJob.error && (
                <Alert severity="error" sx={{ fontSize: 12 }}>{migJob.error}</Alert>
              )}

              {/* Test of the waiting copy (migration-test.ts) */}
              <MigrationTestBanner job={migJob} />

              {/* Logs */}
              {migJob.logs?.length > 0 && (
                <Box sx={{ position: 'relative' }}>
                <CopyLogsButton sx={{ position: 'absolute', top: 4, right: 12, zIndex: 1 }} getText={() => migrationLogText(migJob.logs)} />
                <LiveLogBox lineCount={migJob.logs.length} resetKey={migJob.id} sx={{ p: 1.5, pr: 6, bgcolor: theme.palette.mode === 'dark' ? 'rgba(0,0,0,0.3)' : 'rgba(0,0,0,0.03)', fontFamily: '"JetBrains Mono", monospace', fontSize: 11, maxHeight: 250, overflow: 'auto', borderRadius: 1.5, lineHeight: 1.8 }}>
                  <MigrationLogLines logs={migJob.logs} />
                </LiveLogBox>
                </Box>
              )}
            </Stack>
            </MigrationLiveColumns>
          )}

          {/* Loading state while starting */}
          {esxiMigrateVm && migStarting && !migJobId && (
            <Box sx={{ py: 4, textAlign: 'center' }}>
              <CircularProgress size={32} />
              <Typography variant="body2" sx={{ mt: 1, opacity: 0.6 }}>{t('inventoryPage.esxiMigration.startingMigration')}</Typography>
            </Box>
          )}
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          {!migJobId ? (
            <>
              {migStep === 'review' ? (
                <Button onClick={() => setMigStep('config')} disabled={migStarting} startIcon={<i className="ri-arrow-left-line" style={{ fontSize: 16 }} />} sx={{ textTransform: 'none' }}>
                  {t('inventoryPage.esxiMigration.back')}
                </Button>
              ) : (
                <Button onClick={() => setEsxiMigrateVm(null)} disabled={migStarting}>{t('common.cancel')}</Button>
              )}
              <Button
                variant="outlined"
                data-testid="migration-launch"
                disabled={(() => {
                  // Review step (#317): the edited values can block the launch,
                  // and every form gate below keeps applying, so a preflight or
                  // space verdict that changes meanwhile still holds the job.
                  if (migStep === 'review' && !reviewIsValid(migHardware, migNics, migDisks)) return true
                  // Base requirements (always apply)
                  if (!migTargetConn || !migTargetNode || !migTargetStorage || migStarting) return true
                  // Block migration when the user picked a VMID that conflicts
                  // or is malformed. `idle`, `available` and `checking` all
                  // pass — `checking` only locks the button while debounced
                  // verification runs, but our 400ms debounce is short enough
                  // that the user clicking Migrate then will simply pre-empt
                  // the check, and the backend re-validates the range anyway.
                  if (migTargetVmid && (migTargetVmidStatus === 'taken' || migTargetVmidStatus === 'invalid')) return true
                  const isV2vVcenter = (esxiMigrateVm?.hostType === 'vcenter' && migType !== 'warm') || esxiMigrateVm?.hostType === 'hyperv' || esxiMigrateVm?.hostType === 'nutanix'
                  const isWindowsGuest = !!esxiMigrateVm?.guestOS?.toLowerCase().includes('win')
                  // Direct-ESXi Windows Cold is auto-routed through virt-v2v by the API
                  // for automatic driver injection, so we gate on the same deps as vCenter.
                  const isDirectEsxiWinCold = !isV2vVcenter && isWindowsGuest && migType === 'cold' && !coldSkipsV2v
                  const needsV2vDeps = isV2vVcenter || isDirectEsxiWinCold
                  // vSAN source: tested HERE, above the needsV2vDeps branch, because that
                  // branch returns false on its own and used to swallow the check for the
                  // one population that needs it most (direct-ESXi Windows cold, routed to
                  // virt-v2v over `-i vmx -it ssh`, which cannot read a vSAN object
                  // either). The alert above the button was always shown; only the gate
                  // was dead. Found during the #292 recette.
                  if (vsanBlocksDirectEsxiRun(vsanBlocksMigration, migType, isV2vVcenter)) return true
                  // Power-state gate: cold needs the VM off. Applies to every source
                  // type. Auto-power-off is intentionally NOT done here - the user
                  // toggles VM state on the source hypervisor themselves so a surprise
                  // shutdown never happens.
                  const isRunning = esxiMigrateVm?.status === 'running' || esxiMigrateVm?.status === 'poweredOn'
                  if (migType === 'cold' && isRunning) return true
                  if (migType === 'warm' && !isRunning) return true
                  // The node cannot reach the address the disks are downloaded from,
                  // or the check is still running for this target.
                  if (coldSourceBlocksLaunch(coldSourceCurrent)) return true
                  // The conversion would refuse the guest once its disks are copied.
                  if (migType === 'cold' && guestSystemDrive?.room === 'low') return true
                  if (needsV2vDeps) {
                    if (!vcenterPreflight?.checked) return false // preflight not run yet, don't pre-gate
                    // The packages only matter when virt-v2v runs (#1575).
                    if (!coldSkipsV2v && v2vDepsMissing(vcenterPreflight, isWindowsGuest)) return true
                    // Temp storage room: the source download always lands there, the
                    // converted image only when the target is block storage, since #292
                    // writes it straight onto a file-based target. requiredTempBytes owns
                    // that 1x / 2x rule.
                    if (!migTempStorage) return true
                    const sel = vcenterPreflight.tempStorages?.find(s => s.path === migTempStorage)
                    if (!sel || sel.availableBytes < requiredTempBytes(esxiMigrateVm?.committed || 0, tempStorageTypeForCheck)) return true
                    // Direct-ESXi via v2v also requires SSH + key on the source connection
                    // (virt-v2v -it ssh doesn't do password auth).
                    if (isDirectEsxiWinCold && migTargetConn && !migPveConnections.find((c: any) => c.id === migTargetConn)?.sshEnabled) return true
                    return false
                  }
                  // Every offline path stages the source disks on the temporary storage
                  // (XCP-ng VHD download, ESXi in-house pipeline). Without a choice the
                  // engine falls back to the node's root filesystem when the target is
                  // block storage, so the choice is mandatory whenever the picker is shown.
                  if (migType !== 'warm' && vcenterPreflight?.tempStorages && vcenterPreflight.tempStorages.length > 0) {
                    if (!migTempStorage) return true
                    const tempSel = vcenterPreflight.tempStorages.find(s => s.path === migTempStorage)
                    if (!tempSel || tempSel.availableBytes < requiredTempBytes(esxiMigrateVm?.committed || 0, tempStorageTypeForCheck)) return true
                  }
                  // ESXi-direct path: SSH must be configured on the target Proxmox
                  // connection and sshfs/pv must be available when those modes selected.
                  if (migTargetConn && !migPveConnections.find((c: any) => c.id === migTargetConn)?.sshEnabled) return true
                  if (migSshfsAvailable === false && (migTransferMode === 'sshfs' || migType === 'sshfs_boot')) return true
                  if (warmStorageBlocked) return true
                  if (downtimeBudgetInvalid) return true
                  // Warm: require a CURRENT successful readiness check for the selected
                  // node. warmPreflightCurrent is null unless the verdict matches the chosen
                  // target, so this blocks a missing, stale (prior-node), in-flight, or
                  // failed check, and a click can't beat the verdict to fire a doomed
                  // migration. Cluster-auto is not gated (the engine backstop covers it).
                  if (migType === 'warm' && migTargetNode !== '__auto__' && !warmPreflightCurrent?.ok) return true
                  // Guest conversion asked for at cutover but the node cannot do it: install
                  // what is missing or switch the conversion off, never a silent fallback.
                  if (migType === 'warm' && conversionMissing.length > 0) return true
                  // Nor when the node has no room to convert it: free it up and check again.
                  if (conversionSpaceShort) return true
                  // Warm: the selected storage cannot hold the source disks (or could not be read).
                  if (migType === 'warm' && warmSpaceShort) return true
                  // Review step (#317 lot 2): a kept disk on a file-based storage, or a
                  // per-storage space verdict missing, pending or short.
                  if (warmBlockedDisks.length > 0) return true
                  if (migType === 'warm' && (reviewSpacePending || reviewSpaceShort.length > 0)) return true
                  // Warm: the node cannot reach the VMkernel adapter the copy goes through (roadmap#53).
                  if (migType === 'warm' && warmCopyUnreachable) return true
                  if (zeroRateLimitInvalid) return true
                  if (copyRateInvalid) return true
                  return false
                })()}
                sx={{ textTransform: 'none' }}
                startIcon={migStarting ? <CircularProgress size={16} color="inherit" /> : <img src={theme.palette.mode === 'dark' ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" width={16} height={16} />}
                onClick={() => { if (isVmwareSource && migStep === 'config') enterReview(); else void launchMigration() }}
              >
                {isVmwareSource && migStep === 'config' ? t('inventoryPage.esxiMigration.review') : t('inventoryPage.esxiMigration.startMigration')}
              </Button>
            </>
          ) : (
            <>
              {migJob && !['completed', 'failed', 'cancelled'].includes(migJob.status) && (
                <>
                  {/* Same control as the VM panel. The operator who started the
                      run is looking at this dialog, so the switchover has to be
                      reachable from here and not only from the inventory. */}
                  <SyncIntervalButton job={migJob} size="medium" />
                  <MigrationTestButton job={migJob} size="medium" />
                  <WarmCutoverButton job={migJob} size="medium" />
                  <ForcePowerOffButton job={migJob} size="medium" />
                  <RootChoiceButton job={migJob} size="medium" />
                  <Button
                    color="error"
                    onClick={() => {
                      // preparing_disks is deliberately absent: nothing has been
                      // copied while the targets are still being allocated/zeroed,
                      // so cancelling frees the volumes without a confirm (#612).
                      const hasCopiedData = ['full_copy', 'delta_sync', 'awaiting_cutover', 'cutover', 'verify'].includes(migJob.status)
                      if (hasCopiedData) {
                        setCancelMigConfirmOpen(true)
                      } else {
                        void cancelMigrationJob()
                      }
                    }}
                  >
                    {t('inventoryPage.esxiMigration.cancelMigration')}
                  </Button>
                  <Button
                    startIcon={<i className="ri-subtract-line" />}
                    onClick={() => setEsxiMigrateVm(null)}
                    sx={{ textTransform: 'none' }}
                  >
                    {t('inventoryPage.esxiMigration.minimize')}
                  </Button>
                </>
              )}
              {migJob && migJob.status === 'failed' && (
                <Button
                  onClick={async () => {
                    const res = await fetch(`/api/v1/migrations/${migJobId}/retry`, { method: 'POST' })
                    const d = await res.json()
                    if (d.data?.jobId) setMigJobId(d.data.jobId)
                  }}
                >
                  {t('inventoryPage.esxiMigration.retry')}
                </Button>
              )}
              {/* Option state (migType, transfer mode, ...) is reset by
                  useMigrationOptions on the next dialog open, so closing
                  only clears the job view. */}
              {migJob && ['completed', 'failed', 'cancelled'].includes(migJob.status) && (
                <Button onClick={() => { setEsxiMigrateVm(null); setMigJobId(null); setMigJob(null) }}>
                  {t('common.close')}
                </Button>
              )}
            </>
          )}
        </DialogActions>
      </Dialog>

      {/* Confirm Cancel Migration (data already copied) */}
      <CancelMigrationDialog
        open={cancelMigConfirmOpen}
        job={migJob}
        onClose={() => setCancelMigConfirmOpen(false)}
        onConfirm={async removeTarget => {
          setCancelMigConfirmOpen(false)
          await cancelMigrationJob(removeTarget)
        }}
      />

      {/* Bulk Migration Dialog */}
      <Dialog open={bulkMigOpen} onClose={() => { if (!bulkMigStarting && bulkMigJobs.length === 0) setBulkMigOpen(false) }} maxWidth={bulkMigJobs.length === 0 ? 'md' : 'lg'} fullWidth>
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1.5 }}>
          {bulkMigHostInfo?.hostType === 'hyperv'
            ? <img src="/images/hyperv-logo.svg" alt="" width={22} height={22} />
            : <img src={bulkMigHostInfo?.hostType === 'nutanix' ? '/images/nutanix-logo.svg' : bulkMigHostInfo?.hostType === 'hyperv' ? '/images/hyperv-logo.svg' : bulkMigHostInfo?.hostType === 'xcpng' ? '/images/xcpng-logo.svg' : '/images/esxi-logo.svg'} alt="" width={22} height={22} />
          }
          {/* A batch reopened from the server may not match the current selection. */}
          {t('inventoryPage.esxiMigration.bulkMigration')} ({bulkMigJobs.length > 0 ? bulkMigJobs.length : bulkMigSelected.size} VMs)
        </DialogTitle>
        <DialogContent>
          <Stack spacing={2.5} sx={{ mt: 1 }}>
            {/* Selected VMs summary — uses the same VM-icon + status-pastille
                visual as the inventory tree (see InventoryTree.tsx renderVmItem)
                so the user gets a consistent at-a-glance status across the app.
                The hypervisor-specific icon (esxi-vm.svg / ri-computer-line) is
                chosen from bulkMigHostInfo.hostType; the bottom-right dot is
                green=running, orange=paused/suspended, red=stopped.
                Hidden once migration starts (bulkMigJobs populated): the
                per-job progress rows below already list the same VMs with
                live status, so the static summary becomes redundant noise. */}
            {/* Same layout as the single VM dialog (#317): where the VMs go on
                the left, how they get there on the right, both columns ending on
                the same line; stacked on a narrow screen. Warnings span below. */}
            {bulkMigJobs.length === 0 && (
              <>
              <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr', md: '1fr 1fr' }, gap: 2.5, alignItems: 'stretch' }}>
              <Stack spacing={2.5} data-testid="bulk-column-target">
              {(() => {
              // Pick the hypervisor-specific VM icon. Mirrors the small map
              // used in InventoryTree.tsx for the migration section.
              const vmIconByType: Record<string, string | undefined> = {
                vmware: '/images/esxi-vm.svg',
                hyperv: undefined,
                xcpng: undefined,
                nutanix: undefined,
              }
              const vmIconSrc = vmIconByType[bulkMigHostInfo?.hostType || ''] || undefined
              const selectedVms = (bulkMigHostInfo?.vms || []).filter((vm: any) => bulkMigSelected.has(vm.vmid))
              const power = countExtVmPower(selectedVms)
              // Open by default while the list fits on one page.
              const listOpen = bulkSelListOpen ?? selectedVms.length <= BULK_LIST_PER_PAGE
              const { rows, page } = pageOf(selectedVms, bulkSelPage, BULK_LIST_PER_PAGE)
              return (
                <Box sx={{ p: 2, borderRadius: 1.5, bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.02)', border: '1px solid', borderColor: 'divider' }}>
                  <Box
                    onClick={() => setBulkSelListOpen(!listOpen)}
                    data-testid="bulk-selected-summary"
                    sx={{ display: 'flex', alignItems: 'center', gap: 1, cursor: 'pointer', userSelect: 'none' }}
                  >
                    <i className={listOpen ? 'ri-subtract-line' : 'ri-add-line'} style={{ fontSize: 16, opacity: 0.5 }} />
                    <Typography variant="subtitle2" sx={{ color: 'text.secondary', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.5 }}>{t('inventoryPage.esxiMigration.selectedVms')}</Typography>
                    <Typography variant="body2" sx={{ fontSize: 12, fontWeight: 600 }}>
                      {t('inventoryPage.esxiMigration.selectedVmsSummary', { count: selectedVms.length, running: power.running, stopped: power.stopped })}
                    </Typography>
                  </Box>
                  {listOpen && (
                    <Box sx={{ mt: 1 }}>
                      {rows.map((vm: any) => {
                        // Same pastille as the inventory tree; a VMware VM
                        // reports "poweredOn", not "running".
                        const on = isSourcePoweredOn(vm.status)
                        let dotColor = '#f44336'
                        if (on) dotColor = '#4caf50'
                        else if (isSourcePaused(vm.status)) dotColor = '#ed6c02'
                        return (
                          <Box key={vm.vmid} sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 0.3 }}>
                            <Box component="span" sx={{ position: 'relative', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 14, height: 14, flexShrink: 0 }}>
                              {vmIconSrc
                                ? <img src={vmIconSrc} alt="" width={14} height={14} style={{ opacity: 0.7 }} />
                                : <i className="ri-computer-line" style={{ fontSize: 14, opacity: 0.7 }} />
                              }
                              <Box
                                data-testid={`bulk-selected-dot-${vm.vmid}`}
                                data-power={on ? 'on' : 'off'}
                                sx={{
                                  position: 'absolute', bottom: -2, right: -3,
                                  width: 7, height: 7, borderRadius: '50%',
                                  bgcolor: dotColor,
                                  border: '1.5px solid', borderColor: 'background.paper',
                                  boxShadow: on ? `0 0 4px ${dotColor}` : 'none',
                                }}
                              />
                            </Box>
                            <Typography variant="body2" sx={{ fontSize: 12, fontWeight: 600 }}>{vm.name || vm.vmid}</Typography>
                          </Box>
                        )
                      })}
                      {selectedVms.length > BULK_LIST_PER_PAGE && (
                        <TablePagination
                          component="div"
                          count={selectedVms.length}
                          page={page}
                          onPageChange={(_e, p) => setBulkSelPage(p)}
                          rowsPerPage={BULK_LIST_PER_PAGE}
                          rowsPerPageOptions={[BULK_LIST_PER_PAGE]}
                          sx={{ ...STICKY_PAGER_SX, '& .MuiTablePagination-toolbar': { minHeight: 36, pl: 0 } }}
                        />
                      )}
                    </Box>
                  )}
                </Box>
              )
            })()}

                <Box sx={{ display: 'flex', justifyContent: 'center' }}>
                  <i className="ri-arrow-down-line" style={{ fontSize: 24, color: theme.palette.primary.main }} />
                </Box>

                {/* Target config — reuse same selectors as single migration */}
                <Box sx={{ flexGrow: 1, p: 2, borderRadius: 1.5, bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.02)', border: '1px solid', borderColor: 'divider' }}>
                  <Typography variant="subtitle2" sx={{ mb: 1.5, color: 'text.secondary', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.5 }}>{t('inventoryPage.esxiMigration.targetProxmox')}</Typography>
                  <Stack spacing={2}>
                    <FormControl fullWidth size="small">
                      <InputLabel>{t('inventoryPage.esxiMigration.targetNode')}</InputLabel>
                      <Select
                        /*
                         * Value encoding: "<connId>::<node>" for a specific node,
                         * "<connId>::__auto__" for cluster-wide round-robin auto.
                         * The legacy global "__auto__" is gone — it silently picked
                         * the first connection and was unusable in multi-cluster
                         * setups (migNodes stayed empty, bulk distribution failed).
                         * Auto is now per-cluster so the user explicitly picks
                         * WHICH cluster to spread the batch across.
                         */
                        value={migTargetConn && migTargetNode ? `${migTargetConn}::${migTargetNode}` : ''}
                        onChange={e => {
                          const val = e.target.value as string
                          const [connId, node] = val.split('::')
                          setMigTargetConn(connId || '')
                          setMigTargetNode(node || '')
                          setMigTargetStorage('')
                          setMigNetworkBridge('')
                        }}
                        label={t('inventoryPage.esxiMigration.targetNode')}
                        renderValue={(val) => {
                          const [connId, node] = (val as string).split('::')
                          const conn = migPveConnections.find((c: any) => c.id === connId)
                          const opt = migNodeOptions.find((o: any) => o.connId === connId && o.node === node)
                          const isCluster = conn?.hosts?.length > 1
                          const isDarkRv = theme.palette.mode === 'dark'
                          if (!conn) return ''
                          // Auto mode tied to a cluster: show a clear label that
                          // makes the scope obvious ("Auto across <cluster>") so
                          // the user knows the batch lands only on that cluster's
                          // nodes, not everywhere.
                          if (node === '__auto__') return (
                            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                              <i className="ri-equalizer-line" style={{ fontSize: 14, color: theme.palette.primary.main }} />
                              <Typography variant="body2" sx={{ fontWeight: 500 }}>
                                {t('inventoryPage.esxiMigration.autoDistribute')} — {conn.name}
                              </Typography>
                            </Box>
                          )
                          return (
                            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                              <Box component="span" sx={{ position: 'relative', display: 'inline-flex', alignItems: 'center', width: 14, height: 14, flexShrink: 0 }}>
                                <img src={isDarkRv ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" width={14} height={14} style={{ opacity: 0.8 }} />
                                <Box sx={{ position: 'absolute', bottom: -2, right: -2, width: 7, height: 7, borderRadius: '50%', bgcolor: opt?.status === 'online' ? 'success.main' : 'error.main', border: '1.5px solid', borderColor: 'background.paper' }} />
                              </Box>
                              <Typography variant="body2" sx={{ fontWeight: 500 }}>{isCluster ? `${node} (${conn.name})` : conn.name}</Typography>
                            </Box>
                          )
                        }}
                      >
                        {migPveConnections.map((conn: any, connIdx: number) => {
                          const isCluster = conn.hosts?.length > 1
                          const isDark = theme.palette.mode === 'dark'
                          const connNodes = migNodeOptions.filter((o: any) => o.connId === conn.id)
                          const items: React.ReactNode[] = []
                          if (connIdx > 0) items.push(<Divider key={`div-${conn.id}`} />)
                          if (isCluster) {
                            items.push(
                              <MenuItem key={`header-${conn.id}`} disabled sx={{ opacity: '1 !important', py: 0.5, minHeight: 32, bgcolor: isDark ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.03)' }}>
                                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%' }}>
                                  <i className="ri-server-fill" style={{ fontSize: 14, opacity: 0.8 }} />
                                  <Typography variant="caption" sx={{ fontWeight: 700, textTransform: 'uppercase', letterSpacing: 0.5, fontSize: 10, color: 'text.secondary' }}>
                                    {conn.name}
                                  </Typography>
                                  <Chip size="small" label="Cluster" sx={{ height: 16, fontSize: 9, fontWeight: 600 }} />
                                </Box>
                              </MenuItem>
                            )
                            // Per-cluster Auto entry: round-robin across THIS cluster's
                            // nodes only. Previously there was a single global Auto that
                            // silently bound to the first connection — unusable in multi-
                            // cluster setups. Exposing it per-cluster makes the scope
                            // obvious to the user.
                            items.push(
                              <MenuItem key={`${conn.id}::__auto__`} value={`${conn.id}::__auto__`} sx={{ pl: 4 }}>
                                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%' }}>
                                  <i className="ri-equalizer-line" style={{ fontSize: 16, color: theme.palette.primary.main, width: 14 }} />
                                  <Box>
                                    <Typography variant="body2" sx={{ fontWeight: 600, fontSize: 13 }}>
                                      {t('inventoryPage.esxiMigration.autoDistribute')}
                                    </Typography>
                                    <Typography variant="caption" sx={{ color: 'text.secondary', fontSize: 10 }}>
                                      {t('inventoryPage.esxiMigration.autoDistributeDesc')}
                                    </Typography>
                                  </Box>
                                </Box>
                              </MenuItem>,
                            )
                            connNodes.forEach((node: any) => {
                              items.push(
                                <MenuItem key={`${conn.id}::${node.node}`} value={`${conn.id}::${node.node}`} sx={{ pl: 4 }}>
                                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%' }}>
                                    <Box component="span" sx={{ position: 'relative', display: 'inline-flex', alignItems: 'center', width: 14, height: 14, flexShrink: 0 }}>
                                      <img src={isDark ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" width={14} height={14} style={{ opacity: 0.8 }} />
                                      <Box sx={{ position: 'absolute', bottom: -2, right: -2, width: 7, height: 7, borderRadius: '50%', bgcolor: node.status === 'online' ? 'success.main' : 'error.main', border: '1.5px solid', borderColor: 'background.paper' }} />
                                    </Box>
                                    <Typography variant="body2" sx={{ fontWeight: 500 }}>{node.node}</Typography>
                                    {node.ip && <Typography variant="caption" sx={{ opacity: 0.6, ml: 'auto' }}>{node.ip}</Typography>}
                                  </Box>
                                </MenuItem>
                              )
                            })
                          } else {
                            const node = connNodes[0]
                            if (node) {
                              items.push(
                                <MenuItem key={`${conn.id}::${node.node}`} value={`${conn.id}::${node.node}`}>
                                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%' }}>
                                    <Box component="span" sx={{ position: 'relative', display: 'inline-flex', alignItems: 'center', width: 14, height: 14, flexShrink: 0 }}>
                                      <img src={isDark ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" width={14} height={14} style={{ opacity: 0.8 }} />
                                      <Box sx={{ position: 'absolute', bottom: -2, right: -2, width: 7, height: 7, borderRadius: '50%', bgcolor: node.status === 'online' ? 'success.main' : 'error.main', border: '1.5px solid', borderColor: 'background.paper' }} />
                                    </Box>
                                    <Typography variant="body2" sx={{ fontWeight: 500 }}>{conn.name}</Typography>
                                    {node.ip && <Typography variant="caption" sx={{ opacity: 0.6, ml: 'auto' }}>{node.ip}</Typography>}
                                  </Box>
                                </MenuItem>
                              )
                            }
                          }
                          return items
                        })}
                      </Select>
                    </FormControl>
                    {migTargetNode && (
                      <>
                        <FormControl fullWidth size="small" error={!!migStoragesError} disabled={migStoragesLoading || migStorages.length === 0}>
                          <InputLabel>{t('inventoryPage.esxiMigration.targetStorage')}</InputLabel>
                          <Select
                            value={migTargetStorage}
                            onChange={e => setMigTargetStorage(e.target.value)}
                            label={t('inventoryPage.esxiMigration.targetStorage')}
                            renderValue={(val) => {
                              const s = migStorages.find((s: any) => s.storage === val)
                              if (!s) return ''
                              return (
                                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                                  <i className="ri-hard-drive-2-line" style={{ fontSize: 14, opacity: 0.7 }} />
                                  <Typography variant="body2" sx={{ fontWeight: 500 }}>{s.storage}</Typography>
                                  <Typography variant="caption" sx={{ opacity: 0.5 }}>({s.type})</Typography>
                                </Box>
                              )
                            }}
                          >
                            {migStorages.map((s: any) => {
                              const usedPct = s.total && s.avail ? Math.round(((s.total - s.avail) / s.total) * 100) : 0
                              return (
                                <MenuItem key={s.storage} value={s.storage}>
                                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%' }}>
                                    <i className="ri-hard-drive-2-line" style={{ fontSize: 14, opacity: 0.7 }} />
                                    <Typography variant="body2" sx={{ fontWeight: 500 }}>{s.storage}</Typography>
                                    <Typography variant="caption" sx={{ opacity: 0.5 }}>({s.type})</Typography>
                                    <Box sx={{ ml: 'auto', display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 100 }}>
                                      <Box sx={{ flex: 1, height: 4, bgcolor: 'action.hover', borderRadius: 0, overflow: 'hidden' }}>
                                        <Box sx={{ height: '100%', width: `${usedPct}%`, bgcolor: usedPct > 85 ? 'error.main' : usedPct > 60 ? 'warning.main' : 'success.main', transition: 'width 0.3s' }} />
                                      </Box>
                                      <Typography variant="caption" sx={{ fontSize: '0.6rem', opacity: 0.6, whiteSpace: 'nowrap' }}>
                                        {s.avail ? `${(s.avail / 1073741824).toFixed(1)} GB` : ''}
                                      </Typography>
                                    </Box>
                                  </Box>
                                </MenuItem>
                              )
                            })}
                          </Select>
                          {migStorageHelper}
                          {migTargetNode === '__auto__' && <Typography variant="caption" sx={{ color: 'text.secondary', mt: 0.5, ml: 1.5 }}>{t('inventoryPage.esxiMigration.sharedStorageHint')}</Typography>}
                        </FormControl>
                        {warmStorageBlocked && (
                          <Alert severity="error" sx={{ fontSize: 12 }} icon={<i className="ri-error-warning-line" style={{ fontSize: 18 }} />}>
                            {t('inventoryPage.esxiMigration.warmRequiresBlockStorage', { storage: migTargetStorage, type: migTargetStorageType ?? '' })}
                          </Alert>
                        )}
                        <Box sx={{ display: 'grid', gridTemplateColumns: '1fr 110px', gap: 1 }}>
                          <FormControl fullWidth size="small">
                            <InputLabel>{t('inventoryPage.esxiMigration.networkBridge')}</InputLabel>
                            <Select
                              value={migNetworkBridge}
                              onChange={e => setMigNetworkBridge(e.target.value)}
                              label={t('inventoryPage.esxiMigration.networkBridge')}
                              renderValue={(val) => {
                                const b = migBridges.find((b: any) => b.iface === val)
                                if (!b) return ''
                                return (
                                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                                    <i className="ri-router-line" style={{ fontSize: 14, opacity: 0.7 }} />
                                    <Typography variant="body2" sx={{ fontWeight: 500 }}>{b.iface}</Typography>
                                    {b.comments && <Typography variant="caption" sx={{ opacity: 0.5 }}>({b.comments})</Typography>}
                                  </Box>
                                )
                              }}
                            >
                              {migBridges.map((b: any) => (
                                <MenuItem key={b.iface} value={b.iface}>
                                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, width: '100%' }}>
                                    <i className="ri-router-line" style={{ fontSize: 14, opacity: 0.7 }} />
                                    <Typography variant="body2" sx={{ fontWeight: 500 }}>{b.iface}</Typography>
                                    {b.comments && <Typography variant="caption" sx={{ opacity: 0.5 }}>({b.comments})</Typography>}
                                    {b.cidr && <Typography variant="caption" sx={{ opacity: 0.5, ml: 'auto' }}>{b.cidr}</Typography>}
                                  </Box>
                                </MenuItem>
                              ))}
                            </Select>
                          </FormControl>
                          <TextField
                            size="small"
                            type="number"
                            label={t('inventoryPage.esxiMigration.vlanTag')}
                            placeholder={t('inventoryPage.esxiMigration.vlanTagPlaceholder')}
                            value={canEditVlan ? migVlanTag : ''}
                            disabled={!canEditVlan}
                            onChange={e => setMigVlanTag(e.target.value.replaceAll(/[^0-9]/g, ''))}
                            slotProps={{ htmlInput: { min: 1, max: 4094, inputMode: 'numeric' } }}
                            error={migVlanTag !== '' && (Number(migVlanTag) < 1 || Number(migVlanTag) > 4094)}
                            helperText={!canEditVlan ? t('hardware.nicVlanPermissionRequired') : migVlanTag !== '' && (Number(migVlanTag) < 1 || Number(migVlanTag) > 4094)
                              ? t('inventoryPage.esxiMigration.vlanTagInvalid')
                              : undefined}
                          />
                        </Box>
                        {/* Source network table (ui#1333): VMware sources, whose engines map port groups. */}
                        {(bulkMigHostInfo?.hostType === 'vmware' || bulkMigHostInfo?.hostType === 'vcenter') && migTargetConn && (
                          <BulkNetworkMapTable
                            sourceConnId={bulkMigHostInfo.connectionId}
                            targetConnId={migTargetConn}
                            targetNode={migTargetNode === '__auto__' ? (migNodeOptions.find((o: any) => o.connId === migTargetConn)?.node || '') : migTargetNode}
                            vmids={bulkSelectedVmids}
                            defaultBridge={migNetworkBridge}
                            defaultVlanTag={canEditVlan ? migVlanTag : ''}
                            canEditVlan={canEditVlan}
                            rows={bulkNetworkRows}
                            onRowsChange={setBulkNetworkRows}
                          />
                        )}
                      </>
                    )}
                  </Stack>
                </Box>
                {bulkProjection.length > 0 && <BulkLoadProjectionBlock rows={bulkProjection} nodeStatus={migTargetNodeStatus} />}
              </Stack>

              {/* Right column: the migration itself, type and tuning */}
              <Box sx={{ p: 2, borderRadius: 1.5, bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.02)', border: '1px solid', borderColor: 'divider' }} data-testid="bulk-column-settings">
                <Typography variant="subtitle2" sx={{ mb: 1.5, color: 'text.secondary', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.5 }}>{t('inventoryPage.esxiMigration.migrationSettings')}</Typography>
                <Stack spacing={2}>

                {/* Migration type, hidden for Hyper-V / Nutanix (cold only).
                    vCenter and direct ESXi both support cold + warm. */}
                {bulkMigHostInfo?.hostType !== 'hyperv' && bulkMigHostInfo?.hostType !== 'nutanix' && (
                <Box>
                  <Typography variant="subtitle2" sx={{ mb: 0.75, color: 'text.secondary', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.5 }}>
                    {t('inventoryPage.esxiMigration.migrationType')}
                  </Typography>
                  <Stack direction="row" spacing={1}>
                    {([
                      { value: 'cold' as const, icon: 'ri-shut-down-line', color: 'info.main', labelKey: 'migrationTypeCold', descKey: 'migrationTypeColdDesc' },
                      // Warm (no in-transit loss) for direct ESXi, vCenter and an XCP-ng pool
                      // in the XAPI (direct pool) mode; every other source is offline only.
                      // Same rule as the single VM dialog: warm needs live sources, so the card
                      // is disabled as soon as one selected VM is powered off (the Alert below
                      // names them; deselect them or run them Offline).
                      ...(bulkWarmAllowed
                        ? [{ value: 'warm' as const, icon: 'ri-flashlight-line', color: 'success.main', labelKey: 'migrationTypeWarm', descKey: bulkMigHostInfo?.hostType === 'xcpng' ? 'migrationTypeWarmDescXcpng' : 'migrationTypeWarmDesc', disabled: (bulkMigHostInfo?.vms || []).some((vm: any) => bulkMigSelected.has(vm.vmid) && !isSourcePoweredOn(vm.status)), disabledKey: 'warmNeedsRunningVmsBulk' }]
                        : []),
                    ] as { value: 'cold' | 'warm'; icon: string; color: string; labelKey: string; descKey: string; disabled?: boolean; disabledKey?: string }[]).map(opt => (
                      <MuiTooltip key={opt.value} title={t(`inventoryPage.esxiMigration.${opt.disabled && opt.disabledKey ? opt.disabledKey : opt.descKey}`)} arrow placement="top">
                        <Box
                          onClick={() => { if (!opt.disabled) setMigType(opt.value) }}
                          aria-disabled={opt.disabled || undefined}
                          sx={{
                            flex: 1, py: 1, px: 1.5, borderRadius: 1.5, border: '2px solid', cursor: opt.disabled ? 'not-allowed' : 'pointer', transition: 'all 0.15s',
                            opacity: opt.disabled ? 0.45 : 1,
                            borderColor: migType === opt.value ? `${opt.color}` : 'divider',
                            bgcolor: migType === opt.value ? (theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.04)' : 'rgba(0,0,0,0.02)') : 'transparent',
                            '&:hover': { borderColor: opt.disabled ? 'divider' : `${opt.color}` },
                            display: 'flex', alignItems: 'center', gap: 1, justifyContent: 'center',
                          }}
                        >
                          <i className={opt.icon} style={{ fontSize: 16, color: migType === opt.value ? theme.palette[opt.color.split('.')[0] as 'info' | 'success' | 'warning'].main : undefined, opacity: migType === opt.value ? 1 : 0.6 }} />
                          <Typography variant="body2" sx={{ fontWeight: migType === opt.value ? 700 : 500, fontSize: 12 }} noWrap>
                            {t(`inventoryPage.esxiMigration.${opt.labelKey}`)}
                          </Typography>
                        </Box>
                      </MuiTooltip>
                    ))}
                  </Stack>
                </Box>
                )}

                {/* Transfer method is auto-detected by the backend (SSHFS when ESXi SSH is
                    available, HTTPS otherwise). No user-facing selector — the choice is an
                    implementation detail and was confusing in practice. */}

                {/* sshfs not installed warning */}
                {bulkMigHostInfo?.hostType !== 'vcenter' && bulkMigHostInfo?.hostType !== 'hyperv' && bulkMigHostInfo?.hostType !== 'nutanix' && migSshfsAvailable === false && (migTransferMode === 'sshfs' || migType === 'sshfs_boot') && (
                  <Alert severity="warning" sx={{ fontSize: 12 }} icon={<i className="ri-folder-shared-line" style={{ fontSize: 18 }} />}>
                    {t('inventoryPage.esxiMigration.sshfsNotInstalled')}
                  </Alert>
                )}


                {/* vCenter/Hyper-V info banner for bulk */}
                {bulkMigHostInfo?.hostType === 'vcenter' && (
                  <Alert severity="info" sx={{ fontSize: 12 }} icon={<i className="ri-information-line" style={{ fontSize: 18 }} />}>
                    {migType === 'warm'
                      ? 'Warm migration: each source stays online while changed blocks are copied (CBT) over vCenter, then a short per-VM cutover does a clean guest shutdown before the final sync. No in-transit data loss; vSAN supported. Needs a block-storage target and the VDDK runtime on the Proxmox node(s).'
                      : 'Cold migration: each source VM must be powered off first. virt-v2v handles disk conversion and virtio driver injection automatically.'}
                  </Alert>
                )}
                {bulkMigHostInfo?.hostType === 'hyperv' && (
                  <Alert severity="info" sx={{ fontSize: 12 }} icon={<i className="ri-information-line" style={{ fontSize: 18 }} />}>
                    Cold migration only. The Hyper-V SMB share is mounted on the target Proxmox node automatically, and the disks attached to the VM are read from the Hyper-V host.
                  </Alert>
                )}
                {bulkMigHostInfo?.hostType === 'nutanix' && (
                  <Alert severity="info" sx={{ fontSize: 12 }} icon={<i className="ri-information-line" style={{ fontSize: 18 }} />}>
                    Cold migration only. Disks will be downloaded from Nutanix and converted via virt-v2v with automatic virtio driver injection.
                  </Alert>
                )}

                {(bulkMigHostInfo?.hostType === 'vcenter' || bulkMigHostInfo?.hostType === 'hyperv' || bulkMigHostInfo?.hostType === 'nutanix') && migType !== 'warm' && vcenterPreflight?.checked && !bulkColdSkipsV2v
                  && renderColdUnsupportedWindows((bulkMigHostInfo?.vms || [])
                    .filter((vm: any) => bulkMigSelected.has(vm.vmid))
                    .map((vm: any) => String(vm.guest_OS || vm.guestOS || ''))
                    .find((os: string) => windowsUnsupportedByVirtV2v(os, vcenterPreflight.virtV2v)))}

                {/* vCenter/Hyper-V/Nutanix preflight checklist for bulk migration.
                    Mirrors the single-VM checklist above: the Install button only
                    covers apt-installable deps (virt-v2v / nbdkit / libnbd-bin),
                    virtio-win is a separate manual step surfaced via instructions
                    below and does NOT block the Start Migration button. */}
                {(bulkMigHostInfo?.hostType === 'vcenter' || bulkMigHostInfo?.hostType === 'hyperv' || bulkMigHostInfo?.hostType === 'nutanix') && migType !== 'warm' && vcenterPreflight?.checked && !bulkColdSkipsV2v && (() => {
                  const isAutoBulk = migTargetNode === '__auto__'
                  const checkedNodesBulk = isAutoBulk
                    ? migNodeOptions.filter((o: any) => o.connId === migTargetConn && o.status === 'online').length
                    : 1
                  // Detect whether the user has any Windows VMs in the selected
                  // batch by looking at the Guest OS string each hypervisor
                  // reports (same field shown in the "Guest OS" table column).
                  // If the batch is 100% Linux, virtio-win is irrelevant and we
                  // hide both the checklist row and the manual install block to
                  // avoid noise. Mixed Linux+Windows batches still show it.
                  const selectedVms = (bulkMigHostInfo?.vms || []).filter((vm: any) => bulkMigSelected.has(vm.vmid))
                  const hasWindowsInBatch = selectedVms.some((vm: any) => {
                    const os = (vm.guest_OS || vm.guestOS || '').toString().toLowerCase()
                    return os.includes('win')
                  })
                  const aptChecklistBulk = [
                    { label: 'virt-v2v', installed: vcenterPreflight.virtV2vInstalled, required: true, note: 'VM OS conversion + driver injection' },
                    { label: 'nbdkit', installed: vcenterPreflight.nbdkitInstalled, required: true, note: 'needed by virt-v2v -i disk on vSAN VMs' },
                    { label: 'libnbd-bin (nbdcopy)', installed: vcenterPreflight.nbdcopyInstalled, required: true, note: 'virt-v2v disk copy step' },
                    { label: 'guestfs-tools (rhsrvany)', installed: vcenterPreflight.guestfsToolsInstalled, required: true, note: 'Windows firstboot scripts' },
                    { label: 'ovmf', installed: vcenterPreflight.ovmfInstalled, required: true, note: 'UEFI firmware for output metadata' },
                      { label: 'ntfs-3g system-compression plugin', installed: vcenterPreflight.ntfsCompressionPluginInstalled, required: true, note: 'Windows guests installed with Compact OS' },
                  ]
                  const virtioWinMissingBulk = !vcenterPreflight.virtioWinInstalled && hasWindowsInBatch
                  const missingAptBulk = aptChecklistBulk.some(d => !d.installed)
                  // Only include the virtio-win row in the checklist when the
                  // batch actually contains a Windows guest — no point showing
                  // it otherwise.
                  const fullChecklist = hasWindowsInBatch
                    ? [
                      ...aptChecklistBulk,
                      { label: 'virtio-win ISO', installed: vcenterPreflight.virtioWinInstalled, required: false, note: 'Windows guest drivers — MANUAL install, optional' },
                    ]
                    : aptChecklistBulk
                  if (!missingAptBulk && !virtioWinMissingBulk) {
                    return <MigrationChecksPanel rows={[toolsReadyRow(t, migTargetNode, isAutoBulk ? checkedNodesBulk : null)]} />
                  }
                  return (
                    <>
                    {installErrorAlert}
                    {missingAptBulk && <Alert
                      severity="warning"
                      sx={{ fontSize: 12, '& .MuiAlert-message': { width: '100%' } }}
                      icon={<i className="ri-tools-line" style={{ fontSize: 18 }} />}
                    >
                      <Typography variant="body2" sx={{ fontWeight: 600, mb: 0.5 }}>
                        {isAutoBulk
                          ? `At least one node in the cluster is missing required migration tools (checked ${checkedNodesBulk} online nodes)`
                          : 'Target node is missing required migration tools'}
                      </Typography>
                      <Box component="ul" sx={{ m: 0, pl: 2, mb: 1 }}>
                        {fullChecklist.map(dep => (
                          <Box
                            component="li"
                            key={dep.label}
                            sx={{ listStyle: 'none', display: 'flex', alignItems: 'center', gap: 1, fontSize: 11, py: 0.25, opacity: dep.required ? 1 : 0.7 }}
                          >
                            {dep.installed ? (
                              <i className="ri-checkbox-circle-fill" style={{ fontSize: 14, color: '#2e7d32' }} />
                            ) : (
                              <i className="ri-close-circle-fill" style={{ fontSize: 14, color: dep.required ? '#d32f2f' : '#ed6c02' }} />
                            )}
                            <span><strong>{dep.label}</strong>{dep.note ? <span style={{ opacity: 0.6 }}> — {dep.note}</span> : null}{!dep.required ? <span style={{ opacity: 0.6 }}> (optional)</span> : null}</span>
                          </Box>
                        ))}
                      </Box>
                      <Button
                        size="small"
                        color="warning"
                        variant="contained"
                        disabled={vcenterPreflight.installing}
                        startIcon={vcenterPreflight.installing ? <CircularProgress size={14} color="inherit" /> : <i className="ri-download-line" />}
                        onClick={async () => {
                          // Bulk install target = every online node of the cluster when
                          // Auto is selected, otherwise just the single chosen node.
                          const installNodes = migTargetNode === '__auto__'
                            ? migNodeOptions.filter((o: any) => o.connId === migTargetConn && o.status === 'online').map((o: any) => o.node)
                            : [migTargetNode]
                          await runV2vInstall(installNodes)
                        }}
                        sx={{ textTransform: 'none', fontSize: 11, whiteSpace: 'nowrap' }}
                      >
                        {vcenterPreflight.installing
                          ? (isAutoBulk ? `Installing on ${checkedNodesBulk} nodes…` : 'Installing on target node…')
                          : 'Install missing packages'}
                      </Button>
                    </Alert>}
                    {virtioWinMissingBulk && (() => {
                      const windowsCount = selectedVms.filter((vm: any) => {
                        const os = (vm.guest_OS || vm.guestOS || '').toString().toLowerCase()
                        return os.includes('win')
                      }).length
                      return (
                        <Alert severity="info" sx={{ fontSize: 11, mt: 1, '& .MuiAlert-message': { width: '100%' } }} icon={<i className="ri-windows-line" style={{ fontSize: 18 }} />}>
                          <Typography variant="body2" sx={{ fontWeight: 600, mb: 0.5 }}>
                            virtio-win ISO ({windowsCount} Windows VM{windowsCount === 1 ? '' : 's'} in the batch)
                          </Typography>
                          <Typography variant="body2" sx={{ mb: 1, fontSize: 11 }}>
                            Windows VirtIO drivers required for Windows VMs to boot after conversion.
                          </Typography>
                          {virtioWinProgress ? (
                            <Box>
                              <Box sx={{ display: 'flex', justifyContent: 'space-between', mb: 0.5 }}>
                                <Typography variant="caption" sx={{ fontSize: 10 }}>
                                  Downloading virtio-win.iso… {(virtioWinProgress.sizeBytes / 1048576).toFixed(0)} MB
                                </Typography>
                                <Typography variant="caption" sx={{ fontWeight: 700, fontSize: 10 }}>
                                  {virtioWinProgress.percent}%
                                </Typography>
                              </Box>
                              <LinearProgress variant="determinate" value={virtioWinProgress.percent} sx={{ height: 6, borderRadius: 1 }} />
                            </Box>
                          ) : (
                            <Button
                              size="small"
                              variant="contained"
                              startIcon={<i className="ri-download-2-line" />}
                              onClick={startVirtioWinDownload}
                              sx={{ textTransform: 'none', fontSize: 11 }}
                            >
                              Download virtio-win ISO (~700 MB)
                            </Button>
                          )}
                        </Alert>
                      )
                    })()}
                    </>
                  )
                })()}

                {/* Temporary storage (bulk). Used by virt-v2v and by the direct-ESXi
                    pipeline (SSHFS mount root, VMDK dumps, vmkfstools clone targets).
                    Without this, paths default to /tmp on the target node, which is
                    often a small partition (tmpfs or root FS). For bulk jobs with
                    several multi-GB VMs the dir fills up and subsequent migrations
                    hang or fail with "no space left on device". Hidden for warm:
                    nbdkit streams straight into the target block device, so the
                    2x-disk space requirement would be a false alarm there. */}
                {migType !== 'warm' && vcenterPreflight?.tempStorages && vcenterPreflight.tempStorages.length > 0 && (() => {
                  const selectedBulkVms = (bulkMigHostInfo?.vms || []).filter((vm: any) => bulkMigSelected.has(vm.vmid))
                  // Peak disk usage in bulk = the N biggest committed disks × 2 (source +
                  // converted), N being how many jobs run at once (roadmap#53); sequential
                  // degrades to the biggest VM alone.
                  const requiredBytes = bulkTempBytesRequired(selectedBulkVms.map((vm: any) => vm.committed || 0), bulkConcurrency)
                  return (
                    <Box>
                      <TextField
                        select
                        fullWidth
                        size="small"
                        label="Temporary Storage"
                        required
                        value={migTempStorage}
                        onChange={(e) => setMigTempStorage(e.target.value)}
                        helperText={(() => {
                          const sel = vcenterPreflight.tempStorages.find(s => s.path === migTempStorage)
                          if (!sel) return 'Required: where the source disks are staged on the Proxmox node during the migration'
                          const availGB = (sel.availableBytes / 1073741824).toFixed(1)
                          const reqGB = (requiredBytes / 1073741824).toFixed(1)
                          if (requiredBytes > 0 && sel.availableBytes < requiredBytes) return `Insufficient space: ${availGB} GB available, ~${reqGB} GB required for the ${bulkConcurrency} largest VM(s) running at once`
                          return requiredBytes > 0
                            ? `${availGB} GB available (${sel.filesystem}), ~${reqGB} GB peak needed for ${bulkConcurrency} VM(s) at once`
                            : `${availGB} GB available (${sel.filesystem})`
                        })()}
                        error={(() => {
                          const sel = vcenterPreflight.tempStorages.find(s => s.path === migTempStorage)
                          if (!sel) return !migTempStorage
                          return requiredBytes > 0 ? sel.availableBytes < requiredBytes : false
                        })()}
                      >
                        {vcenterPreflight.tempStorages.map(s => {
                          const usedPct = Math.round(((s.totalBytes - s.availableBytes) / s.totalBytes) * 100)
                          const availGB = (s.availableBytes / 1073741824).toFixed(1)
                          const totalGB = (s.totalBytes / 1073741824).toFixed(1)
                          return (
                            <MenuItem key={s.path} value={s.path}>
                              <Box sx={{ width: '100%' }}>
                                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
                                  <i className="ri-hard-drive-2-line" style={{ fontSize: 14, opacity: 0.5 }} />
                                  <Typography variant="body2" sx={{ fontFamily: '"JetBrains Mono", monospace', fontSize: 12 }}>{s.path}</Typography>
                                  <Typography variant="caption" sx={{ ml: 'auto', opacity: 0.6 }}>
                                    {availGB} / {totalGB} GB free
                                  </Typography>
                                </Box>
                                <LinearProgress
                                  variant="determinate"
                                  value={usedPct}
                                  sx={{
                                    height: 4,
                                    borderRadius: 2,
                                    bgcolor: 'action.hover',
                                    '& .MuiLinearProgress-bar': {
                                      bgcolor: usedPct > 90 ? 'error.main' : usedPct > 70 ? 'warning.main' : 'success.main',
                                      borderRadius: 2,
                                    }
                                  }}
                                />
                              </Box>
                            </MenuItem>
                          )
                        })}
                      </TextField>
                    </Box>
                  )
                })()}

                {/* virt-v2v root filesystem override (#738), same visibility as the
                    Temporary Storage select above; applied to every VM in the batch. */}
                {migType !== 'warm' && vcenterPreflight?.tempStorages && vcenterPreflight.tempStorages.length > 0 && (
                  <TextField
                    fullWidth
                    size="small"
                    label={t('inventoryPage.esxiMigration.v2vRoot')}
                    placeholder={t('inventoryPage.esxiMigration.v2vRootPlaceholder')}
                    value={migV2vRoot}
                    onChange={e => setMigV2vRoot(e.target.value)}
                    helperText={t('inventoryPage.esxiMigration.v2vRootHelp')}
                  />
                )}

                {renderBulkConcurrencyField()}
                {renderAutomaticCutoverSwitch()}
                {renderConvertGuestSwitch(bulkMigHostInfo?.hostType, bulkWindowsGuest)}
                {renderDowntimeBudgetField()}
                {renderSyncIntervalField()}
                {renderCopyRateFields(true)}
                {renderNfcConcurrencyField(bulkMigHostInfo?.hostType === 'vcenter')}
                {renderZeroRateLimitField()}
                {renderCopyVmkSelect()}
                {renderIntegrityNote(bulkMigHostInfo?.hostType)}

                {renderCpuTypeBlock(bulkEl10Names)}

                <FormControlLabel
                  control={<Switch size="small" checked={migStartAfter} onChange={(_, v) => setMigStartAfter(v)} />}
                  label={<Typography variant="body2">{t('inventoryPage.esxiMigration.startAfterMigration')}</Typography>}
                />

                {/* Post-migration qcow2 conversion (#595) — thick LVM targets only */}
                {renderQcow2ConvertSwitch()}

                {/* Disk profile (ui#1331) and MAC policy (ui#1330) of the whole batch. */}
                <DiskProfileField value={migDiskProfile} onChange={setMigDiskProfile} />
                <FormControlLabel
                  control={<Switch size="small" checked={bulkRegenerateMacs} onChange={(_, v) => setBulkRegenerateMacs(v)} data-testid="bulk-regenerate-macs" />}
                  label={<Typography variant="body2">{t('inventoryPage.esxiMigration.bulkRegenerateMacs')}</Typography>}
                />
                {bulkRegenerateMacs && (
                  <Alert severity="warning" sx={{ fontSize: 12 }} data-testid="bulk-mac-warning">{t('inventoryPage.esxiMigration.macChangeWarning')}</Alert>
                )}
                </Stack>
              </Box>
              </Box>

                {/* SSH warning — not needed for vCenter */}
                {bulkMigHostInfo?.hostType !== 'vcenter' && bulkMigHostInfo?.hostType !== 'hyperv' && bulkMigHostInfo?.hostType !== 'nutanix' && migTargetConn && !migPveConnections.find((c: any) => c.id === migTargetConn)?.sshEnabled && (
                  <Alert severity="error" sx={{ fontSize: 12 }} icon={<i className="ri-ssh-line" style={{ fontSize: 18 }} />}>{t('inventoryPage.esxiMigration.sshRequired')}</Alert>
                )}

                {migType === 'warm' && bulkMigHostInfo?.vms && (() => {
                  const stoppedVms = bulkMigHostInfo.vms.filter((vm: any) => bulkMigSelected.has(vm.vmid) && !isSourcePoweredOn(vm.status))
                  return stoppedVms.length > 0 ? (
                    <Alert severity="error" sx={{ fontSize: 12 }}>
                      {t('inventoryPage.esxiMigration.warmNeedsRunningVmsBulk')}
                      <Box component="ul" sx={{ m: 0, mt: 0.5, pl: 2 }}>
                        {stoppedVms.slice(0, BULK_WARN_NAMES).map((vm: any) => (
                          <li key={vm.vmid}><strong>{vm.name || vm.vmid}</strong></li>
                        ))}
                        {stoppedVms.length > BULK_WARN_NAMES && <li>{t('inventoryPage.esxiMigration.andMoreVms', { count: stoppedVms.length - BULK_WARN_NAMES })}</li>}
                      </Box>
                    </Alert>
                  ) : null
                })()}

                {migType === 'cold' && bulkMigHostInfo?.vms && (() => {
                  const runningVms = bulkMigHostInfo.vms.filter((vm: any) => bulkMigSelected.has(vm.vmid) && (vm.status === 'running' || vm.status === 'poweredOn'))
                  return runningVms.length > 0 ? (
                    <Alert severity="warning" sx={{ fontSize: 12 }}>
                      {t('inventoryPage.esxiMigration.coldMigrationRunningVms')}
                      <Box component="ul" sx={{ m: 0, mt: 0.5, pl: 2 }}>
                        {runningVms.slice(0, BULK_WARN_NAMES).map((vm: any) => (
                          <li key={vm.vmid}><strong>{vm.name || vm.vmid}</strong></li>
                        ))}
                        {runningVms.length > BULK_WARN_NAMES && <li>{t('inventoryPage.esxiMigration.andMoreVms', { count: runningVms.length - BULK_WARN_NAMES })}</li>}
                      </Box>
                    </Alert>
                  ) : null
                })()}
              </>
            )}

            {/* What blocks the launch stays in view above the buttons: the
                content scrolls, and these alerts come last in it. */}
            <Box data-testid="bulk-blocking-alerts" sx={{ position: 'sticky', bottom: 0, zIndex: 2, bgcolor: 'background.paper', pt: 3.5, display: 'flex', flexDirection: 'column', gap: 1, '&:empty': { display: 'none' } }}>
              {bulkMigJobs.length === 0 && migType === 'warm' && <BulkWarmReadinessAlert readiness={bulkWarm} />}
              {bulkMigJobs.length === 0 && <ColdBatchReachAlert state={bulkColdReach} />}
              {bulkMigJobs.length === 0 && <GuestSpaceBatchAlert vms={bulkLowSpace} unknown={bulkSpaceUnknown} />}
              {bulkMigJobs.length === 0 && bulkCopy.problems.length > 0 && (
                <Alert severity="error" data-testid="bulk-copy-error">
                  {bulkCopy.problems.map((p, i) => {
                    const where = { device: p.device, address: p.address, host: p.host }
                    const vc = p.vcenter
                    let text: string
                    if (p.kind === 'noNode') {
                      const noNodeKey = vc?.resolved ? 'inventoryPage.esxiMigration.copyNoNodeVcenterUnreachable' : 'inventoryPage.esxiMigration.copyNoNodeVcenterUnresolved'
                      text = vc
                        ? t(noNodeKey, { vm: p.vm ?? '', host: vc.host })
                        : t('inventoryPage.esxiMigration.copyNoNode', { vm: p.vm ?? '', ...where })
                    } else if (p.error) {
                      text = t('inventoryPage.esxiMigration.copyProbeFailed', { node: p.node ?? '', ...where, error: p.error })
                    } else {
                      // roadmap#175: the vCenter on 443 and/or the adapter on 902.
                      const vcKey = vc?.resolved ? 'inventoryPage.esxiMigration.copyVcenterUnreachable' : 'inventoryPage.esxiMigration.copyVcenterUnresolved'
                      text = [
                        ...(vc ? [t(vcKey, { node: p.node ?? '', host: vc.host })] : []),
                        ...(p.ports?.length ? [t('inventoryPage.esxiMigration.copyUnreachable', { node: p.node ?? '', ...where, ports: p.ports.join(' / ') })] : []),
                        // The vCenter answers (no vCenter problem) but not the host on 902.
                        ...(!vc && bulkMigHostInfo?.hostType === 'vcenter' && p.ports?.includes(902) ? [t('inventoryPage.esxiMigration.copyHostedCloudHint')] : []),
                      ].map(sentence => (/[.!?]$/.test(sentence) ? sentence : `${sentence}.`)).join(' ')
                    }
                    return <Typography key={i} variant="body2">{text}</Typography>
                  })}
                </Alert>
              )}
              {bulkMigJobs.length === 0 && bulkCopy.problems.length === 0 && bulkCopy.infos.length > 0 && (
                <Alert severity="info" data-testid="bulk-copy-info">
                  {bulkCopy.infos.map((info, i) => (
                    <Typography key={i} variant="body2">{t('inventoryPage.esxiMigration.copyOnlyNodes', { vm: info.vm, nodes: info.nodes.join(', '), excluded: info.excluded.join(', ') })}</Typography>
                  ))}
                </Alert>
              )}

              {bulkMigJobs.length === 0 && (['problems', 'warnings'] as const).map(kind => {
                let list = bulkSpace.warnings
                if (kind === 'problems') list = bulkSpace.status === 'blocked' ? bulkSpace.problems : []
                if (list.length === 0) return null
                return (
                  <Alert key={kind} severity={kind === 'problems' ? 'error' : 'warning'} data-testid={kind === 'problems' ? 'bulk-space-error' : 'bulk-space-warning'}>
                    {list.map((p, i) => {
                      const values = { storage: p.storage, node: p.node ?? '', free: (p.availableBytes / 1073741824).toFixed(1), need: (p.requiredBytes / 1073741824).toFixed(1), error: p.error ?? '' }
                      const shape = p.node ? 'Node' : 'Shared'
                      const key = p.error ? 'batchSpaceUnreadable' : `batchSpace${p.estimated ? 'Estimated' : ''}${shape}`
                      return <Typography key={i} variant="body2">{t(`inventoryPage.esxiMigration.${key}`, values)}</Typography>
                    })}
                  </Alert>
                )
              })}

              {bulkMigJobs.length === 0 && bulkStartError && (
                <Alert severity="error" data-testid="bulk-start-error">
                  <Typography variant="body2" sx={{ fontWeight: 700 }}>{t('inventoryPage.esxiMigration.batchStartFailed')}</Typography>
                  <Typography variant="body2">{bulkStartError}</Typography>
                </Alert>
              )}
            </Box>

            {/* Bulk migration progress */}
            {bulkMigJobs.length > 0 && (() => {
              const jobCounts = countBulkJobs(bulkMigJobs)
              const completedCount = jobCounts.completed
              const failedCount = jobCounts.failed
              const globalProgress = bulkMigJobs.length > 0 ? Math.round(bulkMigJobs.reduce((sum, j) => sum + j.progress, 0) / bulkMigJobs.length) : 0
              const allDone = bulkMigJobs.every(j => isTerminalJobStatus(j.status))
              const batchStatus = bulkMigBatch?.status
              const isPaused = batchStatus === 'paused'
              const canSteer = batchStatus === 'running' || isPaused
              const allLogs = (bulkMigLogsFilter
                ? bulkMigJobs.filter(j => j.jobId === bulkMigLogsFilter)
                : bulkMigJobs
              ).flatMap(j => (j.logs || []).map(l => ({ ...l, vmName: j.name }))).sort((a, b) => new Date(a.ts).getTime() - new Date(b.ts).getTime())
              // Two columns (roadmap#53 part B): the jobs and their logs on the
              // left, the throughput of the batch and its target nodes on the right.
              return (
                <MigrationLiveColumns
                  sessionKey={bulkMigBatch?.id || 'bulk'}
                  jobs={bulkLiveJobs}
                  targetConnectionId={bulkMigBatch?.targetConnectionId || migTargetConn || undefined}
                  nodeOptions={migNodeOptions as any[]}
                  active={bulkMigOpen}
                >
                <Stack spacing={1} sx={{ flex: 1, minHeight: 0 }}>
                  {/* Global progress header — collapsible */}
                  <Box
                    onClick={() => setBulkMigProgressExpanded(v => !v)}
                    sx={{ display: 'flex', alignItems: 'center', gap: 1, cursor: 'pointer', userSelect: 'none', py: 0.5 }}
                  >
                    <i className={bulkMigProgressExpanded ? 'ri-subtract-line' : 'ri-add-line'} style={{ fontSize: 18, opacity: 0.5 }} />
                    <Typography variant="body2" sx={{ fontWeight: 700, fontSize: 12, flex: 1 }}>
                      {t('inventoryPage.esxiMigration.bulkMigration')} — {completedCount}/{bulkMigJobs.length} {t('inventoryPage.esxiMigration.completed').toLowerCase()}
                      {failedCount > 0 && <Typography component="span" sx={{ color: 'error.main', fontWeight: 700, fontSize: 12 }}> ({failedCount} {t('inventoryPage.esxiMigration.failed').toLowerCase()})</Typography>}
                      {jobCounts.cancelled > 0 && <Typography component="span" sx={{ color: 'text.secondary', fontWeight: 700, fontSize: 12 }} data-testid="bulk-cancelled-count"> ({jobCounts.cancelled} {t('inventoryPage.esxiMigration.cancelled').toLowerCase()})</Typography>}
                      {!allDone && (
                        <Typography component="span" sx={{ fontSize: 12, fontWeight: 600, opacity: 0.6 }} data-testid="bulk-job-counts">
                          {' · '}{isPaused
                            ? t('inventoryPage.esxiMigration.batchPaused', { running: jobCounts.active - bulkAwaitingCutover.length, queued: jobCounts.queued })
                            : t('inventoryPage.esxiMigration.bulkJobsInFlight', { running: jobCounts.active - bulkAwaitingCutover.length, queued: jobCounts.queued })}
                          {bulkAwaitingCutover.length > 0 && <span data-testid="bulk-waiting-count">{', '}{t('inventoryPage.esxiMigration.bulkJobsWaiting', { waiting: bulkAwaitingCutover.length })}</span>}
                        </Typography>
                      )}
                    </Typography>
                    {/* Steering of the server-side queue. Started jobs always carry
                        on: pause only holds the queued ones back, cancel drops them.
                        Clicks stay here so the collapsible header does not toggle. */}
                    {bulkMigBatch && canSteer && (
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }} onClick={e => e.stopPropagation()}>
                        {batchStatus === 'running' && jobCounts.queued > 0 && (
                          <Button size="small" variant="text" disabled={bulkBatchBusy} startIcon={<i className="ri-pause-line" />} onClick={() => runBulkBatchAction('pause')} sx={{ textTransform: 'none', fontSize: 11, minWidth: 0, py: 0, px: 1 }}>
                            {t('inventoryPage.esxiMigration.pauseBatch')}
                          </Button>
                        )}
                        {isPaused && (
                          <Button size="small" variant="text" disabled={bulkBatchBusy} startIcon={<i className="ri-play-line" />} onClick={() => runBulkBatchAction('resume')} sx={{ textTransform: 'none', fontSize: 11, minWidth: 0, py: 0, px: 1 }}>
                            {t('inventoryPage.esxiMigration.resumeBatch')}
                          </Button>
                        )}
                        {bulkWithSyncInterval.length > 0 && (
                          <Button size="small" variant="text" disabled={bulkBatchBusy} startIcon={<i className="ri-timer-line" />} onClick={() => setBulkSyncIntervalOpen(true)} sx={{ textTransform: 'none', fontSize: 12 }} data-testid="bulk-batch-sync-interval">
                            {t('inventoryPage.esxiMigration.syncIntervalChange')}
                          </Button>
                        )}
                        <CopyRateButton batchId={bulkMigBatch.id} batchStatus={batchStatus} variant="text" />
                        {bulkAwaitingCutover.length > 0 && (
                          <Button size="small" variant="text" color="warning" disabled={bulkBatchBusy} startIcon={<i className="ri-swap-box-line" />} onClick={() => setBulkCutoverOpen(true)} sx={{ textTransform: 'none', fontSize: 12 }} data-testid="bulk-batch-cutover">
                            {t('inventoryPage.esxiMigration.bulkCutover', { count: bulkAwaitingCutover.length })}
                          </Button>
                        )}
                        {jobCounts.queued > 0 && (
                          <Button size="small" variant="text" color="error" disabled={bulkBatchBusy} startIcon={<i className="ri-close-circle-line" />} onClick={() => setBulkCancelConfirmOpen(true)} sx={{ textTransform: 'none', fontSize: 11, minWidth: 0, py: 0, px: 1 }}>
                            {t('inventoryPage.esxiMigration.cancelQueued')}
                          </Button>
                        )}
                      </Box>
                    )}
                    <Typography variant="caption" sx={{ fontWeight: 700, opacity: 0.6 }}>{globalProgress}%</Typography>
                  </Box>
                  {bulkBatchError && (
                    <Alert severity="error" onClose={() => setBulkBatchError(null)} sx={{ py: 0 }} data-testid="bulk-batch-error">
                      {bulkBatchError}
                    </Alert>
                  )}
                  <LinearProgress
                    variant="determinate"
                    value={globalProgress}
                    color={allDone ? (failedCount > 0 ? 'error' : 'success') : 'primary'}
                    sx={{ height: 6, borderRadius: 3 }}
                  />

                  {/* Individual jobs — shown when expanded.
                      Each row reuses the source-logo → animated-flow → Proxmox-logo
                      visual from the single-VM modal (search "migFlow" above), but
                      shrunk to fit a list row. The flowing dots are rendered ONLY
                      for the job(s) currently transferring/converting; queued jobs
                      show a paused icon, completed jobs show a solid green line,
                      failed jobs show a red cross. This makes it obvious at a glance
                      WHICH VM is actively moving without parsing the chip text. */}
                  {bulkMigProgressExpanded && (() => {
                    // Resolve the source hypervisor logo once for the whole batch
                    // (every VM in the batch shares the same source connection).
                    const srcLogo =
                      bulkMigHostInfo?.hostType === 'hyperv' ? '/images/hyperv-logo.svg' :
                      bulkMigHostInfo?.hostType === 'nutanix' ? '/images/nutanix-logo.svg' :
                      bulkMigHostInfo?.hostType === 'xcpng' ? '/images/xcpng-logo.svg' :
                      '/images/esxi-logo.svg'
                    const dstLogo = theme.palette.mode === 'dark' ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'
                    // Failed and running jobs first, so what needs attention is on page one.
                    const { rows: jobRows, page: jobPage } = pageOf(orderBulkJobs(bulkMigJobs), bulkJobPage, BULK_LIST_PER_PAGE)
                    return (
                      <Box sx={{ pl: 1 }}>
                        {jobRows.map((job) => {
                          const isDone = job.status === 'completed'
                          const isFailed = job.status === 'failed'
                          // Cancelled reads as greyed out, not as a failure: most are
                          // queued jobs dropped by "Cancel queued" that never ran.
                          const isCancelled = job.status === 'cancelled'
                          const isQueued = job.status === 'queued'
                          const isActive = !isDone && !isFailed && !isCancelled && !isQueued
                          const rowTone = bulkJobRowTone({ isDone, isFailed, isCancelled, isQueued, isPaused, inTest: job.inTest })
                          return (
                            <Box key={job.vmid} sx={{ display: 'flex', alignItems: 'center', gap: 1, py: 0.75, borderBottom: '1px solid', borderColor: 'divider', '&:last-child': { borderBottom: 'none' } }}>
                              {/* Source hypervisor logo */}
                              <Box sx={{
                                width: 24, height: 24, borderRadius: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
                                bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.04)',
                                border: '1px solid', borderColor: isDone ? 'success.main' : isFailed ? 'error.main' : 'divider',
                                opacity: isQueued || isCancelled ? 0.4 : 1,
                              }}>
                                <img src={srcLogo} alt="" width={14} height={14} style={{ opacity: isDone ? 0.4 : 1 }} />
                              </Box>
                              {/* Animated flow track (dots flow only for the active job).
                                  Same migFlow keyframe as the single-VM upper block;
                                  duration/spacing are slightly tighter to match the
                                  smaller track length. */}
                              <Box sx={{ width: 70, position: 'relative', height: 16, display: 'flex', alignItems: 'center', flexShrink: 0 }}>
                                <Box sx={{ position: 'absolute', inset: 0, top: '50%', height: 2, transform: 'translateY(-50%)', bgcolor: rowTone.line, borderRadius: 1, opacity: isQueued || isCancelled ? 0.3 : 1 }} />
                                {isActive && [0, 1, 2, 3].map(idx => (
                                  <Box key={idx} sx={{
                                    position: 'absolute', width: 5, height: 5, borderRadius: '50%',
                                    bgcolor: 'primary.main',
                                    animation: 'migFlowBulk 1.6s ease-in-out infinite',
                                    animationDelay: `${idx * 0.4}s`,
                                    opacity: 0,
                                    '@keyframes migFlowBulk': {
                                      '0%': { left: '0%', opacity: 0, transform: 'scale(0.5)' },
                                      '15%': { opacity: 1, transform: 'scale(1)' },
                                      '85%': { opacity: 1, transform: 'scale(1)' },
                                      '100%': { left: '100%', opacity: 0, transform: 'scale(0.5)' },
                                    },
                                  }} />
                                ))}
                                {isFailed && (
                                  <Box sx={{ position: 'absolute', left: '50%', top: '50%', transform: 'translate(-50%, -50%)', color: 'error.main', fontSize: 14, lineHeight: 1 }}>
                                    <i className="ri-close-circle-fill" />
                                  </Box>
                                )}
                                {isCancelled && (
                                  <Box sx={{ position: 'absolute', left: '50%', top: '50%', transform: 'translate(-50%, -50%)', color: 'text.disabled', fontSize: 12, lineHeight: 1 }}>
                                    <i className="ri-close-circle-line" />
                                  </Box>
                                )}
                                {isQueued && (
                                  <Box sx={{ position: 'absolute', left: '50%', top: '50%', transform: 'translate(-50%, -50%)', color: 'text.disabled', fontSize: 12, lineHeight: 1 }}>
                                    <i className="ri-pause-circle-line" />
                                  </Box>
                                )}
                              </Box>
                              {/* Proxmox logo */}
                              <Box sx={{
                                width: 24, height: 24, borderRadius: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
                                bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.04)',
                                border: '1px solid', borderColor: isDone ? 'success.main' : isFailed ? 'error.main' : 'divider',
                                opacity: isQueued || isCancelled ? 0.4 : 1,
                              }}>
                                <img src={dstLogo} alt="" width={14} height={14} style={{ opacity: isDone ? 1 : 0.6 }} />
                              </Box>
                              {/* VM name + thin progress bar */}
                              <Box sx={{ flex: 1, minWidth: 0 }}>
                                <Typography variant="body2" sx={{ fontWeight: 600, fontSize: 12 }} noWrap>{job.name}</Typography>
                                <LinearProgress
                                  variant={job.status === 'pending' ? 'indeterminate' : 'determinate'}
                                  value={isQueued ? 0 : job.progress}
                                  color={isDone ? 'success' : isFailed ? 'error' : 'primary'}
                                  sx={{ height: 4, borderRadius: 2, mt: 0.5, ...(isQueued ? { opacity: 0.3 } : {}) }}
                                />
                              </Box>
                              <Chip
                                size="small"
                                label={rowTone.labelKey ? t(`inventoryPage.esxiMigration.${rowTone.labelKey}`) : `${job.progress}%`}
                                sx={{
                                  height: 20, fontSize: 10, fontWeight: 700, minWidth: 50,
                                  bgcolor: rowTone.chipBg,
                                  color: rowTone.chipColor,
                                }}
                              />
                            </Box>
                          )
                        })}
                        {bulkMigJobs.length > BULK_LIST_PER_PAGE && (
                          <TablePagination
                            component="div"
                            count={bulkMigJobs.length}
                            page={jobPage}
                            onPageChange={(_e, p) => setBulkJobPage(p)}
                            rowsPerPage={BULK_LIST_PER_PAGE}
                            rowsPerPageOptions={[BULK_LIST_PER_PAGE]}
                            sx={{ ...STICKY_PAGER_SX, '& .MuiTablePagination-toolbar': { minHeight: 36, pl: 0 } }}
                            data-testid="bulk-job-pagination"
                          />
                        )}
                      </Box>
                    )
                  })()}

                  {/* Logs section — collapsible */}
                  <Box
                    onClick={() => setBulkMigLogsExpanded(v => !v)}
                    sx={{ display: 'flex', alignItems: 'center', gap: 1, cursor: 'pointer', userSelect: 'none', py: 0.5, mt: 1 }}
                  >
                    <i className={bulkMigLogsExpanded ? 'ri-subtract-line' : 'ri-add-line'} style={{ fontSize: 18, opacity: 0.5 }} />
                    <Typography variant="body2" sx={{ fontWeight: 700, fontSize: 12 }}>
                      {t('inventoryPage.esxiMigration.migrationLogs')}
                    </Typography>
                    <Typography component="span" variant="caption" sx={{ opacity: 0.4 }}>({allLogs.length})</Typography>
                    {allLogs.length > 0 && (
                      // The lines shown: the VM filter applies, the VM is named when the batch has several.
                      <CopyLogsButton
                        sx={{ ml: 'auto' }}
                        getText={() => migrationLogText(allLogs.map(l => ({ ...l, vmName: bulkMigJobs.length > 1 ? l.vmName : undefined })))}
                      />
                    )}
                  </Box>

                  {bulkMigLogsExpanded && (
                    <Box sx={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                      {/* VM filter: one chip per VM for a small batch, a list past
                          BULK_LOG_CHIPS_MAX VMs so a large one stays readable. */}
                      {bulkMigJobs.length > BULK_LOG_CHIPS_MAX && (
                        <TextField
                          select
                          size="small"
                          value={bulkMigLogsFilter ?? ''}
                          onChange={e => setBulkMigLogsFilter(e.target.value || null)}
                          label={t('inventoryPage.esxiMigration.logsOfVm')}
                          sx={{ mb: 1, minWidth: 260 }}
                          slotProps={{ select: { displayEmpty: true }, inputLabel: { shrink: true }, htmlInput: { 'data-testid': 'bulk-logs-vm-filter' } }}
                        >
                          <MenuItem value="">{t('inventoryPage.esxiMigration.allVms')}</MenuItem>
                          {bulkMigJobs.filter(j => j.jobId).map(j => (
                            <MenuItem key={j.jobId} value={j.jobId}>{j.name}</MenuItem>
                          ))}
                        </TextField>
                      )}
                      {bulkMigJobs.length > 1 && bulkMigJobs.length <= BULK_LOG_CHIPS_MAX && (
                        <Box sx={{ display: 'flex', gap: 0.5, flexWrap: 'wrap', mb: 1 }}>
                          <Chip
                            size="small"
                            label={t('inventoryPage.esxiMigration.allVms')}
                            onClick={() => setBulkMigLogsFilter(null)}
                            sx={{ height: 22, fontSize: 10, fontWeight: 600, bgcolor: !bulkMigLogsFilter ? 'primary.main' : 'action.hover', color: !bulkMigLogsFilter ? 'primary.contrastText' : 'text.secondary' }}
                          />
                          {bulkMigJobs.filter(j => j.jobId).map(j => (
                            <Chip
                              key={j.jobId}
                              size="small"
                              label={j.name}
                              onClick={() => setBulkMigLogsFilter(bulkMigLogsFilter === j.jobId ? null : j.jobId)}
                              sx={{ height: 22, fontSize: 10, fontWeight: 600, bgcolor: bulkMigLogsFilter === j.jobId ? 'primary.main' : 'action.hover', color: bulkMigLogsFilter === j.jobId ? 'primary.contrastText' : 'text.secondary' }}
                            />
                          ))}
                        </Box>
                      )}

                      {/* Log entries */}
                      {/* Grows down to the dialog's bottom edge, like the right-hand panels. */}
                      <LiveLogBox
                        lineCount={allLogs.length}
                        resetKey={bulkMigLogsFilter}
                        wrapperSx={{ flex: 1, minHeight: 250, maxHeight: '55vh', display: 'flex', flexDirection: 'column' }}
                        sx={{ flex: 1, minHeight: 0, overflowY: 'auto', bgcolor: theme.palette.mode === 'dark' ? 'rgba(0,0,0,0.3)' : 'rgba(0,0,0,0.03)', borderRadius: 1, p: 1 }}
                      >
                        {allLogs.length > 0 ? (
                          <Box sx={{ fontFamily: '"JetBrains Mono", monospace', fontSize: 11, lineHeight: 1.6 }}>
                            <MigrationLogLines logs={allLogs} showVm={!bulkMigLogsFilter && bulkMigJobs.length > 1} />
                          </Box>
                        ) : (
                          <Typography variant="caption" sx={{ opacity: 0.4 }}>
                            {t('inventoryPage.esxiMigration.logsWillAppear')}
                          </Typography>
                        )}
                      </LiveLogBox>
                    </Box>
                  )}
                </Stack>
                </MigrationLiveColumns>
              )
            })()}
          </Stack>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          {bulkMigJobs.length === 0 ? (
            <>
              <Button onClick={() => setBulkMigOpen(false)} disabled={bulkMigStarting}>{t('common.cancel')}</Button>
              <Button
                variant="outlined"
                disabled={(() => {
                  if (!migTargetConn || !migTargetNode || !migTargetStorage || bulkMigStarting) return true
                  // Same block-storage rule as the single-VM dialog: both share this
                  // storage picker, so a batch could otherwise be launched into the
                  // engine's refusal one job at a time.
                  if (warmStorageBlocked) return true
                  const isV2vSource = (bulkMigHostInfo?.hostType === 'vcenter' && migType !== 'warm') || bulkMigHostInfo?.hostType === 'hyperv' || bulkMigHostInfo?.hostType === 'nutanix'
                  if (isV2vSource) {
                    // In bulk, virtio-win only blocks a batch holding Windows VMs; no
                    // package matters when the conversion is off (#1575).
                    if (vcenterPreflight?.checked && !bulkColdSkipsV2v && v2vDepsMissing(vcenterPreflight, bulkWindowsGuest)) return true
                  } else {
                    if (migTargetConn && !migPveConnections.find((c: any) => c.id === migTargetConn)?.sshEnabled) return true
                    if (migSshfsAvailable === false && (migTransferMode === 'sshfs' || migType === 'sshfs_boot')) return true
                  }
                  // Batch-wide power-state gates. The inner Alerts list the offending
                  // VMs individually; here we just return true so the button is disabled
                  // whenever the batch mixes the chosen migrationType with an incompatible
                  // VM state.
                  if (migType === 'cold' && bulkMigHostInfo?.vms?.some((vm: any) => bulkMigSelected.has(vm.vmid) && (vm.status === 'running' || vm.status === 'poweredOn'))) return true
                  if (migType === 'warm' && bulkMigHostInfo?.vms?.some((vm: any) => bulkMigSelected.has(vm.vmid) && !isSourcePoweredOn(vm.status))) return true
                  if (zeroRateLimitInvalid) return true
                  if (copyRateInvalid) return true
                  // Offline batches stage every source disk on the temporary storage: mandatory when offered.
                  if (migType !== 'warm' && vcenterPreflight?.tempStorages && vcenterPreflight.tempStorages.length > 0 && !migTempStorage) return true
                  // The target storage cannot hold the whole batch (roadmap#53).
                  if (bulkSpace.status === 'blocked') return true
                  // A target node cannot reach a VM's copy network (warm VMware).
                  if (bulkCopy.problems.length > 0) return true
                  // A target node cannot reach the address the cold batch downloads from.
                  if (coldBatchBlocksLaunch(bulkColdReach)) return true
                  // The conversion would refuse one of the guests once its disks are copied.
                  if (bulkLowSpace.length > 0) return true
                  // A target node is being checked for, or lacks, the warm runtime.
                  if (migType === 'warm' && bulkWarm.blocked) return true
                  // A row of the network table holds a VLAN tag that is not one (ui#1333).
                  if (bulkNetworkRows.some(rowTagInvalid)) return true
                  return false
                })()}
                sx={{ textTransform: 'none' }}
                startIcon={bulkMigStarting ? <CircularProgress size={16} color="inherit" /> : <img src={theme.palette.mode === 'dark' ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" width={16} height={16} />}
                onClick={async () => {
                  if (!bulkMigHostInfo) return
                  setBulkMigStarting(true)
                  setBulkStartError(null)
                  const bulkDiskOptions = buildDiskOptionsPayload(migDiskProfile)
                  const bulkNetworkMap = buildNetworkMapPayload(bulkNetworkRows, canEditVlan)
                  const vmsToMigrate = bulkMigHostInfo.vms.filter((vm: any) => bulkMigSelected.has(vm.vmid))
                  // Round-robin over the target nodes: Auto spreads over the online
                  // nodes of the chosen cluster, a single node takes every VM. Same
                  // distribution as the target-space check above.
                  const nodeList = bulkTargetNodes(migTargetNode, migTargetConn, migNodeOptions as any[])
                  if (nodeList.length === 0) {
                    setBulkMigStarting(false)
                    return
                  }

                  // One entry per VM. The vCenter inventory path is per VM: a batch
                  // may span several ESXi hosts inside the same vCenter.
                  const vms = vmsToMigrate.map((vm: any, idx: number) => ({
                    sourceVmId: vm.vmid,
                    sourceVmName: vm.name || vm.vmid,
                    targetNode: bulkNodeOf(vm.vmid, idx, nodeList),
                    // What the VM needs on the target: the server checks the batch fits.
                    diskBytes: bulkVmDiskBytes(vm),
                    // vCenter inventory path required by libvirt vpx URI (auto-discovered
                    // server-side via SOAP). Same rationale as the single-migration POST:
                    // we don't gate on isVcenterBulk because the bulk host info's
                    // hostType isn't reliably 'vcenter'.
                    ...(vm.vcenterDatacenter && { vcenterDatacenter: vm.vcenterDatacenter }),
                    ...(vm.vcenterCluster && { vcenterCluster: vm.vcenterCluster }),
                    ...(vm.vcenterHost && { vcenterHost: vm.vcenterHost }),
                  }))
                  const isVcenterBulk = bulkMigHostInfo.hostType === 'vcenter'
                  const isHypervBulk = bulkMigHostInfo.hostType === 'hyperv'
                  const isNutanixBulk = bulkMigHostInfo.hostType === 'nutanix'
                  // Cap of this batch (roadmap#53): the server starts the queued jobs
                  // that many at a time, whether or not this tab stays open.
                  try {
                    // The whole batch in one request: the server checks every VM,
                    // then creates the batch and one queued job per VM, or nothing.
                    const res = await fetch('/api/v1/migrations/batches', {
                      method: 'POST',
                      headers: { 'Content-Type': 'application/json' },
                      body: JSON.stringify({
                        sourceConnectionId: bulkMigHostInfo.connectionId,
                        targetConnectionId: migTargetConn,
                        targetStorage: migTargetStorage,
                        networkBridge: migNetworkBridge,
                        // 802.1Q VLAN tag (1-4094); applied to every VM in the
                        // batch since they all land on the same target bridge.
                        ...(canEditVlan && migVlanTag !== '' && Number(migVlanTag) >= 1 && Number(migVlanTag) <= 4094 && {
                          vlanTag: Number(migVlanTag),
                        }),
                        // vCenter supports cold + warm; Hyper-V / Nutanix still force
                        // cold since their pipelines don't have a changed-block transfer
                        // path. sshfs_boot is ESXi-direct only.
                        migrationType: bulkJobMigrationType(migType, { coldOnly: isHypervBulk || isNutanixBulk, vcenter: isVcenterBulk }),
                        transferMode: (isVcenterBulk || isHypervBulk || isNutanixBulk) ? 'v2v' : migTransferMode,
                        startAfterMigration: migStartAfter,
                        // Same storage-type gate as the single-VM payload.
                        convertDisksToQcow2: migConvertToQcow2 && migTargetIsThickLvm,
                        // CPU type of the created VM (roadmap#24), same for the whole batch.
                        cpuType: migCpuType,
                        // tempStorage lets the user pick where virt-v2v writes
                        // temp files (vcenter/hyperv/nutanix) OR where the
                        // direct-ESXi pipeline mounts SSHFS + writes VMDK dumps.
                        // Omit when it's the default /tmp so the server-side
                        // default is used and we don't inadvertently pass an
                        // empty string.
                        ...(migTempStorage && migTempStorage !== '/tmp' && {
                          tempStorage: migTempStorage,
                        }),
                        // virt-v2v root filesystem override (#738); omitted when empty.
                        ...(migV2vRoot.trim() && { v2vRoot: migV2vRoot.trim() }),
                        // Parallel NFC downloads (#807).
                        ...(isVcenterBulk && migType !== 'warm' && { nfcConcurrency: migNfcConcurrency }),
                        // Guest conversion at each VM's automatic cutover (#1000), every warm source.
                        ...(migType === 'warm' && (bulkMigHostInfo.hostType === 'vmware' || isVcenterBulk || bulkMigHostInfo.hostType === 'xcpng') && { convertGuest: migConvertGuest }),
                        // Whether virt-v2v runs on an offline batch from VMware (#1575).
                        ...(coldConversionApplies(bulkMigHostInfo.hostType, migType, bulkWindowsGuest) && { convertGuest: migConvertGuest }),
                        // Thick zeroing cap of a warm batch (roadmap#45).
                        ...(showZeroRateLimit && migZeroRateLimit.trim() !== '' && { zeroRateLimitMBps: Number(migZeroRateLimit.trim()) }),
                        // Copy rate cap of a warm batch, shared by its VMs while they copy.
                        ...copyRatePayload(bulkJobMigrationType(migType, { coldOnly: isHypervBulk || isNutanixBulk, vcenter: isVcenterBulk }), migCopyRateLimit),
                        // MAC policy and disk profile of the batch (ui#1330, #1331), every source;
                        // the network table (ui#1333) on VMware sources, whose engines match port groups.
                        ...(bulkRegenerateMacs && { macPolicy: 'regenerate' as const }),
                        ...(bulkDiskOptions && { diskOptions: bulkDiskOptions }),
                        ...(bulkNetworkMap && (bulkMigHostInfo.hostType === 'vmware' || isVcenterBulk) && { networkMap: bulkNetworkMap }),
                        // VMkernel adapter of the copy (roadmap#53), ESXi-direct batches only.
                        ...(showCopyVmk && migCopyVmk && copyVnic && { copyVmk: migCopyVmk }),
                        // Cutover of the batch: automatic with its downtime budget, or held
                        // for the operator, each VM syncing at the chosen interval meanwhile.
                        ...warmCutoverPayload({ migType: bulkJobMigrationType(migType, { coldOnly: isHypervBulk || isNutanixBulk, vcenter: isVcenterBulk }), manualCutover: migManualCutover, downtimeBudget: migDowntimeBudget, syncIntervalSec: migSyncIntervalSec, defaultSyncIntervalSec: sourceDefaultSyncIntervalSec }),
                        concurrency: bulkConcurrency,
                        vms,
                      }),
                    })
                    const d = await res.json().catch(() => ({}))
                    const jobIds: unknown = d?.data?.jobIds
                    if (!res.ok || !d?.data?.batchId || !Array.isArray(jobIds) || jobIds.length !== vms.length) {
                      // The refusal names the VM it is about, when it is about one.
                      const msg = d?.error || `HTTP ${res.status}`
                      const refused = d?.sourceVmId != null ? vms.find((vm: { sourceVmId: string }) => String(vm.sourceVmId) === String(d.sourceVmId)) : undefined
                      setBulkStartError(refused ? `${refused.sourceVmName}: ${msg}` : msg)
                      return
                    }
                    setBulkMigBatch({ id: d.data.batchId, status: 'running', concurrency: bulkConcurrency, sourceConnectionId: bulkMigHostInfo.connectionId, targetConnectionId: migTargetConn })
                    setBulkMigJobs(vms.map((vm: { sourceVmId: string; sourceVmName: string; targetNode: string }, i: number) => ({
                      vmid: vm.sourceVmId,
                      name: vm.sourceVmName,
                      jobId: String(jobIds[i]),
                      status: 'queued',
                      progress: 0,
                      targetNode: vm.targetNode,
                    })))
                  } catch (e: any) {
                    setBulkStartError(e?.message || String(e))
                  } finally {
                    setBulkMigStarting(false)
                  }
                }}
              >
                {t('inventoryPage.esxiMigration.startMigration')} ({bulkMigSelected.size} VMs)
              </Button>
            </>
          ) : (
            <>
              <Button
                startIcon={<i className="ri-subtract-line" />}
                onClick={() => setBulkMigOpen(false)}
                sx={{ textTransform: 'none' }}
              >
                {t('inventoryPage.esxiMigration.minimize')}
              </Button>
              {bulkMigJobs.every(j => isTerminalJobStatus(j.status)) && (
                <Button onClick={() => { setBulkMigOpen(false); setBulkMigJobs([]); setBulkMigBatch(null); setBulkMigSelected(new Set()) }}>
                  {t('common.close')}
                </Button>
              )}
            </>
          )}
        </DialogActions>
      </Dialog>

      {/* Group cutover of the bulk batch: the VMs waiting for it, all or a selection. */}
      {bulkMigBatch && (
        <BulkCutoverDialog
          open={bulkCutoverOpen}
          batchId={bulkMigBatch.id}
          jobs={bulkAwaitingCutover.map(j => ({ jobId: j.jobId, name: j.name, projectedDowntimeSec: j.projectedDowntimeSec }))}
          onClose={() => setBulkCutoverOpen(false)}
          onDone={() => { void refreshBulkBatch() }}
        />
      )}

      {/* Sync interval of the VMs of the bulk batch that wait for a manual cutover. */}
      {bulkMigBatch && (
        <SyncIntervalDialog
          open={bulkSyncIntervalOpen}
          batchId={bulkMigBatch.id}
          jobs={bulkWithSyncInterval.map(j => ({ jobId: j.jobId, name: j.name, syncIntervalSec: j.syncIntervalSec, suggestedSyncIntervalSec: j.suggestedSyncIntervalSec, measure: j.syncMeasure }))}
          onClose={() => setBulkSyncIntervalOpen(false)}
          onDone={() => { void refreshBulkBatch() }}
        />
      )}

      {/* Cancel the queued jobs of the bulk batch: started ones carry on. */}
      <Dialog open={bulkCancelConfirmOpen} onClose={() => setBulkCancelConfirmOpen(false)} maxWidth="xs" fullWidth>
        <DialogTitle>{t('inventoryPage.esxiMigration.cancelQueuedConfirmTitle')}</DialogTitle>
        <DialogContent>
          <DialogContentText>
            {t('inventoryPage.esxiMigration.cancelQueuedConfirmBody', { count: bulkMigJobs.filter(j => j.status === 'queued').length })}
          </DialogContentText>
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setBulkCancelConfirmOpen(false)}>{t('common.back')}</Button>
          <Button
            color="error"
            variant="contained"
            disabled={bulkBatchBusy}
            onClick={async () => { setBulkCancelConfirmOpen(false); await runBulkBatchAction('cancel-queued') }}
          >
            {t('inventoryPage.esxiMigration.cancelQueued')}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Enterprise Upgrade Dialog */}
      <Dialog open={upgradeDialogOpen} onClose={() => setUpgradeDialogOpen(false)} maxWidth="xs" fullWidth>
        <DialogTitle sx={{ display: 'flex', alignItems: 'center', gap: 1.5, pb: 1, pr: 5 }}>
          <Box sx={{ width: 40, height: 40, borderRadius: 2, bgcolor: 'warning.main', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
            <i className="ri-lock-line" style={{ fontSize: 20, color: '#fff' }} />
          </Box>
          {t('inventoryPage.esxiMigration.enterpriseRequired')}
          <IconButton onClick={() => setUpgradeDialogOpen(false)} sx={{ position: 'absolute', right: 8, top: 8 }}>
            <i className="ri-close-line" style={{ fontSize: 20 }} />
          </IconButton>
        </DialogTitle>
        <DialogContent>
          <Typography variant="body2" sx={{ opacity: 0.8, mb: 2 }}>
            {t('inventoryPage.esxiMigration.enterpriseRequiredDesc')}
          </Typography>
          <Box sx={{ p: 2, borderRadius: 2, bgcolor: 'action.hover', display: 'flex', alignItems: 'center', gap: 2 }}>
            <Box sx={{ display: 'flex', gap: 1.5 }}>
              <img src={bulkBatchSourceLogo(esxiMigrateVm?.hostType)} alt="" width={24} height={24} />
              <i className="ri-arrow-right-line" style={{ fontSize: 20, opacity: 0.4 }} />
              <img src={theme.palette.mode === 'dark' ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" width={24} height={24} />
            </Box>
            <Box>
              <Typography variant="body2" sx={{ fontWeight: 700 }}>{sourceHypervisorName(esxiMigrateVm?.hostType)} → Proxmox VE</Typography>
              <Typography variant="caption" sx={{ opacity: 0.6 }}>Enterprise / Enterprise+</Typography>
            </Box>
          </Box>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button
            variant="contained"
            color="warning"
            startIcon={<i className="ri-vip-crown-line" />}
            onClick={() => { setUpgradeDialogOpen(false); window.open('https://www.proxcenter.io/', '_blank', 'noopener,noreferrer') }}
            sx={{ textTransform: 'none' }}
          >
            {t('inventoryPage.esxiMigration.upgradePlan')}
          </Button>
        </DialogActions>
      </Dialog>

      {/* Action feedback — replaces every alert() that used to leak as a
          native browser popup (backup started, HA group/rule delete error,
          ESXi migration start failure). 4s for success, sticky-until-click
          for errors so the user has time to read the underlying message. */}
      <Snackbar
        open={snackbar.open}
        autoHideDuration={snackbar.severity === 'error' ? null : 4000}
        onClose={() => setSnackbar(s => ({ ...s, open: false }))}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
      >
        <Alert
          onClose={() => setSnackbar(s => ({ ...s, open: false }))}
          severity={snackbar.severity}
          variant="filled"
          sx={{ width: '100%' }}
        >
          {snackbar.message}
        </Alert>
      </Snackbar>

    </>
  )
}
