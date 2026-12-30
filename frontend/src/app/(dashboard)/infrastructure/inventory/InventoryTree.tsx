'use client'

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { paletteColor } from '@/utils/paletteColor'
import { useTranslations } from 'next-intl'
import { useOpenConsole } from '@/components/console-windows/ConsoleWindowsProvider'
import { guestType } from '@/lib/console/windows'
import { useVirtualizer } from '@tanstack/react-virtual'
import { fetchConnectionsNetworks, type HostBridgeItem, type HostVlanItem, type SdnVnetItem } from '@/lib/proxmox/fetchConnectionsNetworks'
import { guestMatchesSearch } from '@/lib/inventory/guestSearch'
import { bulkPowerMessage, bulkPowerSeverity, readPerNodePreference, runBulkGuestPower, type BulkPowerAction } from '@/lib/inventory/bulkGuestPower'
import { GuestSelectionBar, hasPowerRight, useCanTagGuests, useGuestPowerRights, usePickedGuestSelection } from '@/components/GuestSelection'
import { useTreeGuestPick } from './hooks/useTreeGuestPick'
import { bridgeLabel } from '@/lib/proxmox/hostVlanMap'
import { sdnSegmentLabel, type SdnVnet } from '@/lib/proxmox/sdnVnetMap'
import { isIntegrating } from '@/lib/k8s/clusterHealthStatus'

import { SimpleTreeView, TreeItem } from '@mui/x-tree-view'
import { 
  Alert,
  Box,
  CircularProgress,
  Collapse,
  Divider,
  IconButton, 
  InputAdornment,
  ListItemIcon,
  ListItemText,
  Menu,
  MenuItem,
  LinearProgress,
  TextField,
  ToggleButton,
  ToggleButtonGroup,
  Tooltip, 
  Typography,
  useTheme
} from '@mui/material'
// RemixIcon replacements for @mui/icons-material
const RefreshIcon = (props: any) => <i className="ri-refresh-line" style={{ fontSize: props?.fontSize === 'small' ? 18 : 20, color: paletteColor(props?.sx?.color), ...props?.style }} />
const SearchIcon = (props: any) => <i className="ri-search-line" style={{ fontSize: props?.fontSize === 'small' ? 18 : 20, color: paletteColor(props?.sx?.color), ...props?.style }} />
const ClearIcon = (props: any) => <i className="ri-close-circle-line" style={{ fontSize: props?.fontSize === 'small' ? 18 : 20, color: paletteColor(props?.sx?.color), ...props?.style }} />
const PlayArrowIcon = (props: any) => <i className="ri-play-fill" style={{ fontSize: props?.fontSize === 'small' ? 18 : 20, color: paletteColor(props?.sx?.color), ...props?.style }} />
const StopIcon = (props: any) => <i className="ri-stop-fill" style={{ fontSize: props?.fontSize === 'small' ? 18 : 20, color: paletteColor(props?.sx?.color), ...props?.style }} />
const PowerSettingsNewIcon = (props: any) => <i className="ri-shut-down-line" style={{ fontSize: props?.fontSize === 'small' ? 18 : 20, color: paletteColor(props?.sx?.color), ...props?.style }} />
/* PauseIcon, TerminalIcon, MoveUpIcon, ContentCopyIcon, DescriptionIcon → ./components/TreeDialogs */

import { resolveVmPowerAction } from './helpers'
import { applyInventoryEvents } from './applyInventoryEvents'
import { GuestSortContext, sortClusterGuests } from './guestSort'
import { useExpectedVmStatuses } from './hooks/useExpectedVmStatuses'
import { networkConnKey } from './networkConnKey'
import { useRBAC } from '@/contexts/RBACContext'
import { showsClusterLevel } from '@/lib/rbac/scopeKinds'
import { useLicense, Features } from '@/contexts/LicenseContext'
import { k8sSectionAccess } from '@/lib/k8s/license/access'
import { useTagColors } from '@/contexts/TagColorContext'
import { useTenant } from '@/contexts/TenantContext'
import { useTaskTracker } from '@/hooks/useTaskTracker'
import { useMyVdcs } from '@/hooks/useMyVdcs'
import { readVdcContextCookie } from '@/lib/vdc/contextCookie'
import { describeVmLoadFailure, describeVmLoadTimeout, externalVmFetchTimeoutMs } from '@/lib/inventory/externalVmFetch'
import { StatusIcon, NodeIcon, ClusterIcon } from './components/TreeIcons'
import { VmItem } from './components/VmItem'
import TreeDialogs from './components/TreeDialogs'
import { ContextMenuHeader, contextMenuPaperSx, MenuIcon } from './components/contextMenuParts'
import { waitForNodeMaintenance } from '@/lib/inventory/waitForNodeMaintenance'
import PoolDialog, { type PoolDialogState, type PoolOwner } from './components/PoolDialog'
import PoolMembersDialog, { type PoolMembersState } from './components/PoolMembersDialog'
import { isVdcPool } from './components/poolMembers'
import { InventoryLoadedContext } from './inventoryLoadedContext'
import { healthDotColor, type K8sClusterRow } from './k8s/ClusterCard'
import { podPhaseColor } from '@/lib/k8s/overviewCharts'
import { distroLogo } from '@/lib/k8s/distros'
import type { ListResourcesResult, ResourceListItem } from '@/lib/k8s/types'
import { bucketK8sPods } from './k8sTreePods'
import K8sSpinner from '@/components/k8s/K8sSpinner'
import { K8sSectionCounts } from './k8s/K8sSectionCounts'
import type { ClusterCounts } from '@/lib/k8s/server/counts'

// Node readiness → status-dot colour for the node rows.
function nodeDotColor(ready?: string): string {
  if (ready === 'True') return '#4caf50'
  if (ready === 'False') return '#f44336'

  return '#9e9e9e'
}

// Re-export for external consumers (e.g. InventoryDetails.tsx)
export { StatusIcon, NodeIcon, ClusterIcon, getVmIcon } from './components/TreeIcons'

/* StatusIcon, NodeIcon, ClusterIcon → ./components/TreeIcons */

export type InventorySelection =
  | { type: 'root'; id: 'root' } // Nœud racine de l'inventaire
  | { type: 'cluster'; id: string } // id = connectionId
  | { type: 'node'; id: string } // id = connectionId:node
  | { type: 'vm'; id: string } // id = connectionId:node:type:vmid
  | { type: 'storage'; id: string } // (réservé)
  | { type: 'pbs'; id: string } // id = pbsConnectionId (serveur PBS)
  | { type: 'datastore'; id: string } // id = pbsConnectionId:datastoreName
  | { type: 'pbs-datastore'; id: string } // alias for datastore
  | { type: 'ext'; id: string } // id = connectionId (external hypervisor host)
  | { type: 'extvm'; id: string } // id = connectionId:vmid (external hypervisor VM)
  | { type: 'storage-root'; id: 'storage-root' }
  | { type: 'storage-cluster'; id: string }
  | { type: 'storage-node'; id: string }
  | { type: 'network-root'; id: 'network-root' }
  | { type: 'net-conn'; id: string }
  | { type: 'net-node'; id: string }
  | { type: 'net-vlan'; id: string }
  | { type: 'net-vnet'; id: string } // SDN VNet: id = `connId:node:vnetId`
  | { type: 'net-bridge'; id: string } // host bridge: id = `connId:node:iface:tag`
  /** Tenant-only: SDN VNet selected from the Network tree.
   *  id = `tvnet:<vdcId>:<displayName>` */
  | { type: 'tvnet'; id: string }
  | { type: 'backup-root'; id: 'backup-root' }
  | { type: 'migration-root'; id: 'migration-root' }
  | { type: 'kubernetes-root'; id: 'kubernetes-root' }
  // id = KubernetesCluster.id; optional `view` = resource apiKind to deep-link
  // the cluster detail pane to (e.g. 'node' | 'pod'), omitted for overview.
  | { type: 'kubernetes-cluster'; id: string; view?: string; item?: ResourceListItem }

export type ViewMode = 'tree' | 'vms' | 'hosts' | 'pools' | 'tags' | 'templates' | 'favorites'

// What a Kubernetes cluster row expands to: its nodes, or its namespaces for a project member.
type K8sTreeGroup = 'node' | 'namespace'

export type AllVmItem = {
  connId: string
  connName: string
  node: string
  type: 'qemu' | 'lxc'
  vmid: string
  name: string
  status?: string
  cpu?: number
  maxcpu?: number
  mem?: number
  maxmem?: number
  disk?: number
  maxdisk?: number
  diskTotal?: number  // #938: sum of every attached disk; maxdisk is the boot disk only
  uptime?: number | string | null
  ip?: string | null
  snapshots?: number
  tags?: string[]
  pool?: string | null
  template?: boolean
  hastate?: string
  hagroup?: string
  lock?: string  // PVE lock type: "migrate", "backup", "snapshot", etc.
  isCluster?: boolean
  osInfo?: { type: 'linux' | 'windows' | 'other'; name: string | null; version: string | null; kernel: string | null } | null
  isMigrating?: boolean  // true si la VM est en cours de migration
  migrationTarget?: string  // node cible de la migration
}

export type HostItem = {
  key: string
  node: string
  connId: string
  connName: string
  status?: string   // node status: online, offline, etc.
  cpu?: number      // node-level CPU usage (fraction 0-1)
  mem?: number      // node-level used memory (bytes)
  maxmem?: number   // node-level total memory (bytes)
  vms: AllVmItem[]
}

/** What the Pools view of the details panel can ask the tree, which owns the pool dialogs. */
export type PoolActions = { create: () => void; members: (poolid: string) => void }

export type PoolItem = {
  pool: string
  // Commentaire Proxmox (le premier non vide si le pool existe sur plusieurs clusters).
  comment?: string
  vms: AllVmItem[]
}

export type TagItem = {
  tag: string
  vms: AllVmItem[]
}

type Props = {
  selected: InventorySelection | null
  onSelect: (sel: InventorySelection | null) => void
  onRefreshRef?: (refresh: () => void) => void  // callback pour exposer la fonction refresh
  /** Pool actions the details panel offers (roadmap#200); null once the tree unmounts. */
  onPoolActions?: (actions: PoolActions | null) => void
  onOptimisticVmStatusRef?: (fn: (connId: string, vmid: string, status: string) => void) => void
  /** Tags written from the selection strip of the tree (#1630). */
  onVmTagsChange?: (connId: string, vmid: string, tags: string[]) => void
  onOptimisticVmTagsRef?: (fn: (connId: string, vmid: string, tags: string[]) => void) => void
  viewMode?: ViewMode  // viewMode contrôlé depuis le parent
  onViewModeChange?: (mode: ViewMode) => void  // callback quand le mode change
  onAllVmsChange?: (vms: AllVmItem[]) => void  // callback pour passer toutes les VMs
  onHostsChange?: (hosts: HostItem[]) => void  // callback pour passer les hosts groupés
  onPoolsChange?: (pools: PoolItem[]) => void  // callback pour passer les pools groupés
  onTagsChange?: (tags: TagItem[]) => void    // callback pour passer les tags groupés
  onPbsServersChange?: (pbs: TreePbsServer[]) => void  // callback pour passer les PBS
  favorites?: Set<string>  // favoris partagés depuis le parent
  onToggleFavorite?: (vm: { connId: string; node: string; type: string; vmid: string | number; name?: string }) => void
  migratingVmIds?: Set<string>  // Set de vmIds en cours de migration (format: "connId:vmid")
  pendingActionVmIds?: Set<string>  // Set de vmIds avec action en cours (format: "connId:vmid")
  onRefresh?: () => void  // callback pour refresh l'arbre
  refreshLoading?: boolean  // loading pendant le refresh
  onCollapse?: () => void  // callback pour collapse/expand le panneau
  isCollapsed?: boolean  // état collapsed du panneau
  allowedViewModes?: Set<ViewMode>  // RBAC-filtered view modes (all if not provided)
  onCreateVm?: (connId: string, node: string) => void  // callback to open Create VM dialog
  onCreateLxc?: (connId: string, node: string) => void  // callback to open Create LXC dialog
  onNodeAction?: (connId: string, node: string, action: 'reboot' | 'shutdown') => void
  onStoragesChange?: (storages: TreeClusterStorage[]) => void
  onExternalHypervisorsChange?: (hypervisors: { id: string; name: string; type: string; vms?: { vmid: string; name: string; status: string; cpu?: number; memory_size_MiB?: number; guest_OS?: string }[] }[]) => void
  showVmId?: boolean
  onToggleShowVmId?: () => void
}

type Connection = {
  id: string
  name: string
}

type NodeItem = {
  node: string
  status?: string
  id?: string
}

type GuestItem = {
  type: string
  node: string
  vmid: string | number
  name?: string
  status?: string
}

export type TreeCluster = {
  connId: string
  name: string
  isCluster: boolean  // true si cluster multi-nodes, false si standalone
  cephHealth?: string // HEALTH_OK, HEALTH_WARN, HEALTH_ERR ou undefined
  sshEnabled?: boolean
  // Pools déclarés par Proxmox, ceux sans aucun invité compris (issue #978).
  // Sans eux la vue Pools ne connaîtrait que les pools cités par une VM.
  pools: string[]
  // Commentaire Proxmox de chaque pool déclaré, par poolid.
  poolComments?: Record<string, string>
  nodes: {
    node: string
    status?: string
    ip?: string
    maintenance?: string
    cpu?: number      // node-level CPU usage (fraction 0-1)
    mem?: number      // node-level used memory (bytes)
    maxmem?: number   // node-level total memory (bytes)
    vms: { type: string; vmid: string; name: string; status?: string; cpu?: number; maxcpu?: number; mem?: number; maxmem?: number; disk?: number; maxdisk?: number; diskTotal?: number; uptime?: number; pool?: string | null; tags?: string | null; template?: boolean; hastate?: string; hagroup?: string; lock?: string }[]
  }[]
}

export type TreeStorageItem = {
  storage: string
  node: string
  type: string
  shared: boolean
  content: string[]
  used: number
  total: number
  usedPct: number
  status: string
  enabled: boolean
  path?: string
}

export type TreeClusterStorage = {
  connId: string
  connName: string
  isCluster: boolean
  nodes: Array<{
    node: string
    status: string
    storages: TreeStorageItem[]
  }>
  sharedStorages: TreeStorageItem[]
}

type TreePbsDatastore = {
  name: string
  path?: string
  comment?: string
  total: number
  used: number
  available: number
  usagePercent: number
  backupCount: number
  vmCount: number
  ctCount: number
  hostCount: number
}

export type TreePbsServer = {
  connId: string
  name: string
  status: 'online' | 'offline'
  version?: string
  uptime?: number
  datastores: TreePbsDatastore[]
  stats: {
    totalSize: number
    totalUsed: number
    datastoreCount: number
    backupCount: number
  }
}

/* ---- Tooltip helpers for nodes, clusters & VMs ---- */

const TOOLTIP_WIDTH = 240

const tooltipSlotProps = {
  tooltip: {
    sx: {
      bgcolor: 'background.paper',
      color: 'text.primary',
      border: '1px solid',
      borderColor: 'divider',
      borderRadius: 1.5,
      boxShadow: 3,
      p: 0,
      width: TOOLTIP_WIDTH,
      overflow: 'hidden',
    }
  }
} as const

function TooltipHeader({ icon, iconElement, label, color }: { icon?: string; iconElement?: React.ReactNode; label: string; color: string }) {
  return (
    // Header in the colours of the theme; the icon carries the kind
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, px: 1.5, py: 0.75, bgcolor: 'action.hover', borderBottom: 1, borderColor: 'divider' }}>
      {iconElement || <Box component='i' className={icon} sx={{ fontSize: 14, color }} />}
      <Typography variant="caption" sx={{ fontWeight: 600, fontSize: 12, color: 'text.primary', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        {label}
      </Typography>
    </Box>
  )
}

function UsageBar({ value, label, icon }: { value: number; label: string; icon: string }) {
  const color = value >= 90 ? 'error.main' : value >= 60 ? 'warning.main' : 'primary.main'

  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
      <i className={icon} style={{ fontSize: 12, opacity: 0.6, width: 14, flexShrink: 0 }} />
      <Typography variant="caption" sx={{ minWidth: 24, fontSize: 11 }}>{label}</Typography>
      <LinearProgress
        variant="determinate"
        value={Math.min(value, 100)}
        sx={{
          flex: 1, height: 4, borderRadius: 2,
          bgcolor: 'action.hover',
          '& .MuiLinearProgress-bar': { borderRadius: 2, bgcolor: color }
        }}
      />
      <Typography variant="caption" sx={{ minWidth: 28, textAlign: 'right', fontSize: 11 }}>{value.toFixed(0)}%</Typography>
    </Box>
  )
}

function TooltipRow({ icon, children }: { icon: string; children: React.ReactNode }) {
  return (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
      <i className={icon} style={{ fontSize: 12, opacity: 0.6, width: 14, flexShrink: 0 }} />
      <Typography variant="caption" sx={{ fontSize: 11 }}>{children}</Typography>
    </Box>
  )
}

function NodeTooltipContent({ name, status, cpu, mem, maxmem, maintenance }: {
  name: string; status?: string; cpu?: number; mem?: number; maxmem?: number; maintenance?: string
}) {
  const theme = useTheme()
  const logoSrc = theme.palette.mode === 'dark' ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'
  const statusColor = status === 'online' ? '#4caf50' : status === 'offline' ? '#f44336' : '#9e9e9e'
  const cpuPct = cpu ? cpu * 100 : 0
  const memPct = mem && maxmem ? (mem / maxmem) * 100 : 0

  return (
    <Box>
      <TooltipHeader
        iconElement={<img src={logoSrc} alt="" style={{ width: 14, height: 14 }} />}
        label={name} color="primary.main"
      />
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, px: 1.5, py: 1 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
          <Box sx={{ width: 6, height: 6, borderRadius: '50%', bgcolor: statusColor, flexShrink: 0, ml: '4px' }} />
          <Typography variant="caption" sx={{ textTransform: 'capitalize', fontSize: 11 }}>
            {maintenance ? `maintenance (${maintenance})` : status || 'unknown'}
          </Typography>
        </Box>
        {cpu != null && <UsageBar value={cpuPct} label="CPU" icon="ri-cpu-line" />}
        {mem != null && maxmem ? <UsageBar value={memPct} label="RAM" icon="ri-ram-line" /> : null}
      </Box>
    </Box>
  )
}

function ClusterTooltipContent({ name, nodes }: {
  name: string; nodes: TreeCluster['nodes']
}) {
  const onlineCount = nodes.filter(n => n.status === 'online').length
  const totalMem = nodes.reduce((acc, n) => acc + (n.maxmem || 0), 0)
  const usedMem = nodes.reduce((acc, n) => acc + (n.mem || 0), 0)
  const avgCpu = nodes.length ? nodes.reduce((acc, n) => acc + (n.cpu || 0), 0) / nodes.length * 100 : 0
  const memPct = totalMem ? (usedMem / totalMem) * 100 : 0

  return (
    <Box>
      <TooltipHeader icon="ri-server-fill" label={name} color="info.main" />
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 0.5, px: 1.5, py: 1 }}>
        <TooltipRow icon="ri-node-tree">{onlineCount}/{nodes.length} nodes online</TooltipRow>
        {avgCpu > 0 && <UsageBar value={avgCpu} label="CPU" icon="ri-cpu-line" />}
        {totalMem > 0 && <UsageBar value={memPct} label="RAM" icon="ri-ram-line" />}
      </Box>
    </Box>
  )
}

type VmContextMenu = {
  mouseX: number
  mouseY: number
  connId: string
  node: string
  type: string
  vmid: string
  name: string
  status?: string
  isCluster: boolean  // pour savoir si on peut migrer
  template?: boolean  // pour savoir si c'est un template
  sshEnabled?: boolean  // pour afficher unlock
} | null

type NodeContextMenu = {
  mouseX: number
  mouseY: number
  connId: string
  node: string
  maintenance?: string
  sshEnabled?: boolean
} | null

/* getVmIcon, TagChip, VmItem, VmItemVariant, VmItemProps → ./components/VmItem */

function itemKey(sel: InventorySelection) {
  return `${sel.type}:${sel.id}`
}

function selectionFromItemId(itemId: string): InventorySelection | null {
  const [type, ...rest] = String(itemId).split(':')
  const id = rest.join(':')

  // Cas spécial pour root
  if (type === 'root') {
    return { type: 'root', id: 'root' }
  }

  if (!id) return null

  if (type === 'cluster' || type === 'node' || type === 'vm' || type === 'storage' || type === 'pbs' || type === 'datastore' || type === 'ext' || type === 'ext-type' || type === 'extvm') {
    return { type: type as any, id } as InventorySelection
  }

  if (type === 'net-conn' || type === 'net-node' || type === 'net-vlan' || type === 'net-vnet' || type === 'storage-cluster' || type === 'storage-node') {
    return { type: type as any, id } as InventorySelection
  }

  if (type === 'net-bridge') {
    // net-bridge:<connId>:<node>:<iface>:<tag> — return a real net-bridge selection
    return { type: 'net-bridge' as 'net-bridge', id }
  }

  if (type === 'tvnet') {
    return { type: 'tvnet', id } as InventorySelection
  }

return null
}

function safeJson<T>(x: any): T {
  // backend renvoie parfois {data: ...}
  return (x?.data ?? x) as T
}

export default function InventoryTree({ selected, onSelect, onRefreshRef, onPoolActions, onOptimisticVmStatusRef, onVmTagsChange, onOptimisticVmTagsRef, viewMode: controlledViewMode, onViewModeChange, onAllVmsChange, onHostsChange, onPoolsChange, onTagsChange, onPbsServersChange, favorites: propFavorites, onToggleFavorite, migratingVmIds, pendingActionVmIds, onRefresh, refreshLoading, onCollapse, isCollapsed, allowedViewModes, onCreateVm, onCreateLxc, onNodeAction, onStoragesChange, onExternalHypervisorsChange, showVmId, onToggleShowVmId }: Readonly<Props>) {
  const t = useTranslations()
  const openConsole = useOpenConsole()
  const theme = useTheme()
  const { isAdmin, scopeTypes, hasPermission, hasPermissionOn, loading: rbacLoading } = useRBAC()
  // The Proxmox estate is read with vm.view (the inventory routes check it).
  // A team with Kubernetes rights only has none: its tree holds Kubernetes
  // alone, and the Proxmox streams are not opened (they would be refused).
  const proxmoxReadable = isAdmin || hasPermission('vm.view')
  // Proxmox pools are per connection; the API re-checks connection.manage on each one.
  const canManagePools = hasPermission('connection.manage')
  const [poolDialog, setPoolDialog] = useState<PoolDialogState>(null)
  const [poolMembersDialog, setPoolMembersDialog] = useState<PoolMembersState>(null)
  const [poolMenu, setPoolMenu] = useState<{ anchor?: HTMLElement; mouseX?: number; mouseY?: number; path: string; count?: number } | null>(null)
  // Kubernetes is the ProxCenter Kubernetes add-on: without it the section
  // stays in Enterprise (it opens on the add-on upsell) and reads nothing,
  // super-admins included (the API answers 403 there too); hidden in Community.
  const { hasFeature, isEnterprise, isLicensed, loading: licenseLoading } = useLicense()
  const k8sAccess = k8sSectionAccess({ licensed: hasFeature(Features.KUBERNETES), licenseLoading, canView: isAdmin || hasPermission('k8s.view'), enterprise: isEnterprise && isLicensed })
  const canSeeK8s = k8sAccess.readClusters
  // Tenants other than the provider get the cloud-style abstraction —
  // shared storages on a multi-tenant cluster would leak other tenants'
  // VMID metadata, so we hide the STORAGES section from them entirely
  // (see also vDC strategy: dedicated storage per tenant for full isolation).
  const { currentTenant, loading: tenantLoading } = useTenant()
  const isProviderTenant = !tenantLoading && currentTenant?.id === 'default'
  // MSP-mode tenants own whole clusters (no vDC slice), so they get the full
  // cluster view like the provider, not the vDC abstraction.
  const isMspTenant = !tenantLoading && currentTenant?.operatingModel === 'msp'
  const isFullClusterView = isProviderTenant || isMspTenant
  // Whether nodes are grouped under their cluster. Gated on the tenant AND on
  // the RBAC scope, like the topology page and the widgets: the previous
  // `!isAdmin` test read is_super_admin, so a provider admin, a tenant admin or
  // an operator on the provider tenant lost the cluster level while the header
  // right above kept counting the clusters they could not see.
  const showClusterLevel = showsClusterLevel({ isFullClusterView, scopeTypes, isSuperAdmin: isAdmin })
  // connectionId → vDC (tenant IaaS only): drives the per-vDC root nodes.
  // Bijective thanks to the DB unique (tenant_id, connection_id). Empty for
  // provider/MSP (their /api/v1/vdcs list is empty or unused) — fail-open to
  // the current tree shape when the fetch errors.
  const { vdcs: myVdcs } = useMyVdcs()
  const vdcByConnId = useMemo(() => {
    const m = new Map<string, { id: string; name: string }>()
    if (!isFullClusterView) {
      for (const v of myVdcs) {
        if (v.enabled !== false && v.connectionId) m.set(v.connectionId, { id: v.id, name: v.name })
      }
    }
    return m
  }, [myVdcs, isFullClusterView])
  // vDC context filter — Network/Backup tenant tree sections (Task 14). A
  // cookie matching one of OUR active vDCs narrows those sections to just
  // that vDC; anything else (unset, foreign, or a disabled vDC) fails open
  // to the union. Same contract as Task 7's InventoryDetails vDC column.
  const ctxCookie = readVdcContextCookie()
  const ctxIsActiveVdc = !isFullClusterView && !!ctxCookie && myVdcs.some((v) => v.id === ctxCookie && v.enabled !== false)
  // Active vDC count, gates the per-vDC group headers in union view: below
  // 2 there is nothing to disambiguate, so grouping stays off everywhere.
  const activeVdcCount = isFullClusterView ? 0 : myVdcs.filter((v) => v.enabled !== false).length
  // Task 16 — single shared gate for the collapsible vDC nodes across all
  // three surfaces (guests / network / backup): aggregated view only (no
  // active precise context) AND at least 2 vDCs to disambiguate. Provider/
  // MSP (`isFullClusterView`), a precise vDC context (`ctxIsActiveVdc`), or
  // a mono-vDC tenant all fall through to the plain pre-vDC-chantier shape
  // on every surface — computed once here and reused everywhere so the
  // three surfaces can never drift apart.
  const showVdcNodes = !isFullClusterView && !ctxIsActiveVdc && activeVdcCount >= 2
  // Expand/collapse persistence is scoped per tenant. In MSP mode each tenant
  // owns different clusters (different connIds), so the persisted expand IDs
  // (`cluster:<connId>`, `node:<connId>:<n>`, ...) of one tenant never match
  // another tenant's tree. With a single global localStorage bucket, switching
  // tenant (which full-reloads via window.location) re-hydrated stale IDs that
  // matched nothing (the tree rendered collapsed), and re-expanding overwrote
  // the shared bucket, so every tenant collapsed the others (discussion #471).
  // Keying each bucket by tenant id gives every tenant its own remembered state.
  const tenantScope = currentTenant?.id ?? 'default'
  const { trackTask } = useTaskTracker()
  const { getColor: getTagColor, loadConnection } = useTagColors()
  const [loading, setLoading] = useState(true)
  // `loading` drops at the first streamed item, before the other servers
  // answered: an empty guest list only means "no guest" once the stream ended.
  const [inventoryLoaded, setInventoryLoaded] = useState(false)
  const onInventoryLoadedChange = React.useContext(InventoryLoadedContext)
  const { mode: guestSort, toggle: onToggleGuestSort } = React.useContext(GuestSortContext)
  const [error, setError] = useState<string | null>(null)
  const [clusters, setClusters] = useState<TreeCluster[]>([])
  const [pbsServers, setPbsServers] = useState<TreePbsServer[]>([])
  const [externalHypervisors, setExternalHypervisors] = useState<{ id: string; name: string; type: string; vms?: { vmid: string; name: string; status: string; cpu?: number; memory_size_MiB?: number; guest_OS?: string; vcenterDatacenter?: string; vcenterCluster?: string; vcenterHost?: string; vcenterHostStatus?: 'ok' | 'warn' | 'crit' | 'unknown'; vcenterHostConnectionState?: string; vcenterHostPowerState?: string }[]; vmsLoading?: boolean; vmsLoadError?: string }[]>([])
  const [clusterStorages, setClusterStorages] = useState<TreeClusterStorage[]>([])
  // Kubernetes clusters for the (Enterprise-only) Kubernetes tree section.
  // Fetched separately from the PVE inventory stream (own REST endpoint),
  // re-fetched on tree refresh via the reloadTick dependency below.
  const [k8sClusters, setK8sClusters] = useState<K8sClusterRow[]>([])
  // Nodes and pods per cluster for the section header; null until read.
  const [k8sCounts, setK8sCounts] = useState<Record<string, ClusterCounts> | null>(null)
  // Per-cluster tree expansion: which clusters show their kind list, and which
  // of those have the Nodes group expanded to individual node rows.
  const [k8sExpanded, setK8sExpanded] = useState<Set<string>>(new Set())
  // Lazily-fetched rows per cluster (populated when the cluster expands): its
  // nodes, or for a project member (no right on the whole cluster, nodes
  // included) the namespaces of its projects.
  const [k8sNodes, setK8sNodes] = useState<Record<string, { kind: K8sTreeGroup; items: ResourceListItem[]; loading: boolean; error: boolean }>>({})
  const k8sNodesFetched = useRef<Set<string>>(new Set())
  // Individual nodes expanded to their pods, keyed `${clusterId}/${nodeName}`.
  const [k8sNodeExpanded, setK8sNodeExpanded] = useState<Set<string>>(new Set())
  // Cluster pods fetched once and grouped by scheduling node (summary.node) and by namespace.
  const [k8sPods, setK8sPods] = useState<Record<string, { byNode: Record<string, ResourceListItem[]>; byNamespace: Record<string, ResourceListItem[]>; loading: boolean; error: boolean; truncated: boolean }>>({})
  const k8sPodsFetched = useRef<Set<string>>(new Set())
  const [reloadTick, setReloadTick] = useState(0)
  // A forced refresh keeps the current tree until the stream ends, which can
  // take as long as the slowest server: show that it is still running.
  const [refreshing, setRefreshing] = useState(false)

  // Load PVE tag color overrides for all connections
  useEffect(() => {
    clusters.forEach(c => loadConnection(c.connId))
  }, [clusters, loadConnection])

  // ProxCenter entity tags (clusters + nodes) loaded from DB
  const [entityTagsMap, setEntityTagsMap] = useState<Map<string, { tags: string[]; type: 'cluster' | 'node'; connId: string; name: string; node?: string }>>(new Map())

  // The tags of the Proxmox clusters and nodes: read with connection.view.
  const canReadEntityTags = hasPermission('connection.view')
  useEffect(() => {
    if (!canReadEntityTags) return
    // Load entity tags from /api/v1/tags/entities (raw SQL, no Prisma select issues)
    const loadEntityTags = async () => {
      const map = new Map<string, { tags: string[]; type: 'cluster' | 'node'; connId: string; name: string; node?: string }>()
      try {
        const res = await fetch('/api/v1/tags/entities', { cache: 'no-store' })
        if (res.ok) {
          const json = await res.json()
          for (const e of json?.data || []) {
            const tags = e.tags ? String(e.tags).split(';').filter(Boolean) : []
            if (tags.length > 0) {
              if (e.entityType === 'cluster') {
                map.set(`cluster:${e.id}`, { tags, type: 'cluster', connId: e.id, name: e.name })
              } else {
                map.set(`node:${e.connectionId}:${e.node}`, { tags, type: 'node', connId: e.connectionId, name: e.node, node: e.node })
              }
            }
          }
        }
      } catch {}
      setEntityTagsMap(map)
    }
    void loadEntityTags()
  }, [reloadTick, canReadEntityTags])
  
  // Helper pour vérifier si une VM est en migration
  const isVmMigrating = useCallback((connId: string, vmid: string) => {
    if (!migratingVmIds) return false
    
return migratingVmIds.has(`${connId}:${vmid}`)
  }, [migratingVmIds])

  // Helper pour vérifier si une VM a une action en cours
  const isVmPendingAction = useCallback((connId: string, vmid: string) => {
    if (!pendingActionVmIds) return false
    return pendingActionVmIds.has(`${connId}:${vmid}`)
  }, [pendingActionVmIds])

  // Favoris : utiliser les props si fournies, sinon état local
  const [localFavorites, setLocalFavorites] = useState<Set<string>>(new Set())
  const favorites = propFavorites ?? localFavorites
  
  // Mode d'affichage: 'tree' (arbre), 'vms' (liste VMs), 'hosts' (par hôte), 'pools' (par pool), 'tags' (par tag), 'favorites' (favoris)
  const [internalViewMode, setInternalViewMode] = useState<ViewMode>(controlledViewMode ?? 'tree')
  
  // Utiliser le viewMode contrôlé s'il est fourni, sinon l'état interne
  const viewMode = controlledViewMode ?? internalViewMode
  
  // Fonction pour changer le viewMode (met à jour l'état interne et notifie le parent)
  const setViewMode = (mode: ViewMode) => {
    setInternalViewMode(mode)
    onViewModeChange?.(mode)
  }
  
  // Synchroniser l'état interne si le viewMode contrôlé change
  useEffect(() => {
    if (controlledViewMode !== undefined && controlledViewMode !== internalViewMode) {
      setInternalViewMode(controlledViewMode)
    }
  }, [controlledViewMode])

  // Controlled tree expansion state
  const [manualExpandedItems, setManualExpandedItems] = useState<string[]>([])
  const programmaticExpand = useRef(false)
  const expandingRef = useRef(false)
  const virtualScrollRef = useRef<HTMLDivElement>(null)
  const [isHydrated, setIsHydrated] = useState(false)

  // Sections collapsed (pour les modes hosts, pools, tags)
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(new Set(['storage', 'pbs', 'migrate-ext', 'k8s']))

  // Task 16 — per-vDC collapse state for the guest list's vDC group nodes
  // (`showVdcNodes`). Expanded by default; persisted per tenant like the
  // other expand/collapse buckets below.
  const [collapsedVdcs, setCollapsedVdcs] = useState<Set<string>>(new Set())

  // Task 16 (round 2) — Network/Backup vDC group nodes (`tvnetgrp:`/
  // `pbsvdcgrp:`) live inside a *controlled* SimpleTreeView, where absence
  // from `expandedItems` means collapsed. A vDC group must render expanded
  // by default, so these two sets are the real source of truth for "the
  // user explicitly collapsed this vDC group" — independent of
  // `networkTreeExpandedItems`/`backupExpandedItems` below, which only ever
  // track manual expand/collapse of regular (non-vDC-group) nodes. See
  // `effectiveNetworkExpanded`/`effectiveBackupExpanded` further down: they
  // union the manual state with "every current vDC group id not in this
  // collapse set," which is immune to `myVdcs` (SWR) reference churn —
  // unlike a once-per-mount "seed expandedItems" effect, which would
  // re-fire and silently re-expand a group the user just collapsed (the
  // Task 6 regression this deliberately avoids repeating).
  const [collapsedNetworkVdcs, setCollapsedNetworkVdcs] = useState<Set<string>>(new Set())
  const [collapsedBackupVdcs, setCollapsedBackupVdcs] = useState<Set<string>>(new Set())

  // Storage tree expanded items (persisted)
  const [storageExpandedItems, setStorageExpandedItems] = useState<string[]>([])

  // Backup (PBS) tree expanded items (persisted)
  const [backupExpandedItems, setBackupExpandedItems] = useState<string[]>([])

  // Migration tree expanded items (persisted)
  const [migrationExpandedItems, setMigrationExpandedItems] = useState<string[]>([])

  // Sections principales (accordéon : une seule ouverte à la fois)
  const mainSections = ['pve', 'storage', 'pbs', 'migrate-ext', 'k8s']

  const toggleSection = (key: string) => {
    setCollapsedSections(prev => {
      const isMainSection = mainSections.includes(key)
      const wasCollapsed = prev.has(key)

      if (isMainSection && wasCollapsed) {
        // Ouvrir cette section, fermer les autres sections principales
        const next = new Set(prev)
        mainSections.forEach(s => next.add(s))
        next.delete(key)
        return next
      }

      // Toggle simple (fermer, ou sections non-principales comme host:xxx, pool:xxx)
      const next = new Set(prev)
      if (wasCollapsed) {
        next.delete(key)
      } else {
        next.add(key)
      }
      return next
    })
  }

  const toggleVdcCollapsed = (vdcId: string) => {
    setCollapsedVdcs(prev => {
      const next = new Set(prev)
      if (next.has(vdcId)) next.delete(vdcId)
      else next.add(vdcId)
      return next
    })
  }

  // Hydrate from localStorage, scoped to the active tenant. We wait for the
  // tenant to resolve so the bucket suffix is known before reading; the persist
  // effects below stay inert until `isHydrated` flips, so nothing is written
  // under a wrong scope in the meantime.
  useEffect(() => {
    if (tenantLoading) return
    const k = (base: string) => `${base}::${tenantScope}`
    try {
      // One-time migration: expand state used to live in un-suffixed global
      // keys. Adopt them into the default scope so existing (single-tenant)
      // installs keep their expand state after upgrading to per-tenant keys.
      if (tenantScope === 'default') {
        for (const base of [
          'inventoryExpandedItems', 'inventoryCollapsedSections',
          'inventoryStorageExpandedItems', 'inventoryBackupExpandedItems',
          'inventoryMigrationExpandedItems', 'inventoryExpandedNetSections',
          'inventoryNetworkTreeExpandedItems',
        ]) {
          const legacy = localStorage.getItem(base)
          if (legacy !== null && localStorage.getItem(k(base)) === null) {
            localStorage.setItem(k(base), legacy)
          }
        }
      }

      const savedExpanded = localStorage.getItem(k('inventoryExpandedItems'))
      if (savedExpanded) setManualExpandedItems(JSON.parse(savedExpanded))

      const savedCollapsed = localStorage.getItem(k('inventoryCollapsedSections'))
      if (savedCollapsed) {
        const parsed = JSON.parse(savedCollapsed)
        setCollapsedSections(new Set(parsed))
      }

      const savedStorageExpanded = localStorage.getItem(k('inventoryStorageExpandedItems'))
      if (savedStorageExpanded) setStorageExpandedItems(JSON.parse(savedStorageExpanded))

      const savedBackupExpanded = localStorage.getItem(k('inventoryBackupExpandedItems'))
      if (savedBackupExpanded) setBackupExpandedItems(JSON.parse(savedBackupExpanded))

      const savedMigrationExpanded = localStorage.getItem(k('inventoryMigrationExpandedItems'))
      if (savedMigrationExpanded) setMigrationExpandedItems(JSON.parse(savedMigrationExpanded))

      // Network state is persisted too so "Expand all" survives navigation
      // symmetrically with the other sub-trees. The actual fetch is deferred
      // until `clusters` arrives via SSE — see the effect that watches
      // `expandedNetSections` + `clusters.length` below.
      const savedNetSections = localStorage.getItem(k('inventoryExpandedNetSections'))
      if (savedNetSections) {
        const parsed = JSON.parse(savedNetSections)
        if (Array.isArray(parsed)) setExpandedNetSections(new Set(parsed))
      }
      const savedNetTreeExpanded = localStorage.getItem(k('inventoryNetworkTreeExpandedItems'))
      if (savedNetTreeExpanded) setNetworkTreeExpandedItems(JSON.parse(savedNetTreeExpanded))

      const savedVdcCollapsed = localStorage.getItem(k('inventoryVdcCollapsed'))
      if (savedVdcCollapsed) {
        const parsed = JSON.parse(savedVdcCollapsed)
        if (Array.isArray(parsed)) setCollapsedVdcs(new Set(parsed))
      }

      const savedNetVdcCollapsed = localStorage.getItem(k('inventoryVdcNetCollapsed'))
      if (savedNetVdcCollapsed) {
        const parsed = JSON.parse(savedNetVdcCollapsed)
        if (Array.isArray(parsed)) setCollapsedNetworkVdcs(new Set(parsed))
      }

      const savedBackupVdcCollapsed = localStorage.getItem(k('inventoryVdcBackupCollapsed'))
      if (savedBackupVdcCollapsed) {
        const parsed = JSON.parse(savedBackupVdcCollapsed)
        if (Array.isArray(parsed)) setCollapsedBackupVdcs(new Set(parsed))
      }
    } catch {}
    setIsHydrated(true)
  }, [tenantLoading, tenantScope])

  // Persist viewMode (only when not externally controlled)
  useEffect(() => {
    if (isHydrated && controlledViewMode === undefined) localStorage.setItem('inventoryViewMode', viewMode)
  }, [viewMode, isHydrated, controlledViewMode])

  // Persist expandedItems
  useEffect(() => {
    if (isHydrated) localStorage.setItem(`inventoryExpandedItems::${tenantScope}`, JSON.stringify(manualExpandedItems))
  }, [manualExpandedItems, isHydrated, tenantScope])

  // Persist collapsedSections
  useEffect(() => {
    if (isHydrated) localStorage.setItem(`inventoryCollapsedSections::${tenantScope}`, JSON.stringify([...collapsedSections]))
  }, [collapsedSections, isHydrated, tenantScope])

  // Persist collapsedVdcs (Task 16)
  useEffect(() => {
    if (isHydrated) localStorage.setItem(`inventoryVdcCollapsed::${tenantScope}`, JSON.stringify([...collapsedVdcs]))
  }, [collapsedVdcs, isHydrated, tenantScope])

  // Persist collapsedNetworkVdcs / collapsedBackupVdcs (Task 16 round 2)
  useEffect(() => {
    if (isHydrated) localStorage.setItem(`inventoryVdcNetCollapsed::${tenantScope}`, JSON.stringify([...collapsedNetworkVdcs]))
  }, [collapsedNetworkVdcs, isHydrated, tenantScope])
  useEffect(() => {
    if (isHydrated) localStorage.setItem(`inventoryVdcBackupCollapsed::${tenantScope}`, JSON.stringify([...collapsedBackupVdcs]))
  }, [collapsedBackupVdcs, isHydrated, tenantScope])

  // Persist storageExpandedItems
  useEffect(() => {
    if (isHydrated) localStorage.setItem(`inventoryStorageExpandedItems::${tenantScope}`, JSON.stringify(storageExpandedItems))
  }, [storageExpandedItems, isHydrated, tenantScope])

  // Persist backupExpandedItems
  useEffect(() => {
    if (isHydrated) localStorage.setItem(`inventoryBackupExpandedItems::${tenantScope}`, JSON.stringify(backupExpandedItems))
  }, [backupExpandedItems, isHydrated, tenantScope])

  // Persist migrationExpandedItems
  useEffect(() => {
    if (isHydrated) localStorage.setItem(`inventoryMigrationExpandedItems::${tenantScope}`, JSON.stringify(migrationExpandedItems))
  }, [migrationExpandedItems, isHydrated, tenantScope])

  // Persistence + re-trigger effects for `expandedNetSections` /
  // `networkTreeExpandedItems` live further down, after their `useState`
  // declarations, to avoid a TDZ on the dependency array (these state
  // hooks are declared in the Network block around line ~2300).

  // Exposer la fonction refresh au parent
  useEffect(() => {
    if (onRefreshRef) {
      onRefreshRef(() => setReloadTick(x => x + 1))
    }
  }, [onRefreshRef])

  // Optimistic status after a power action, from the tree menu or the details
  // panel, held against the live stream until Proxmox reports it.
  const { show: showExpectedVmStatus, hold: holdExpectedStatuses } = useExpectedVmStatuses(setClusters)
  // Kubernetes clusters fetch (Enterprise-only). Mirrors how the dashboard
  // loads them, but keeps the tree's own copy so the section can list clusters
  // as children. Depends on reloadTick so the tree's refresh button re-fetches.
  useEffect(() => {
    if (!canSeeK8s) {
      setK8sClusters([])
      return
    }
    let cancelled = false
    void (async () => {
      try {
        const res = await fetch('/api/v1/k8s/clusters', { cache: 'no-store' })
        if (!res.ok) return
        const data = await res.json()
        if (!cancelled) {
          setK8sClusters(Array.isArray(data?.clusters) ? data.clusters : [])
        }
      } catch {
        /* network error: leave the existing list untouched */
      }
      // The header's counts: two one-item lists per answering cluster, on load and refresh only.
      try {
        const res = await fetch('/api/v1/k8s/clusters/counts', { cache: 'no-store' })
        const data = res.ok ? await res.json() : null
        if (!cancelled && data?.counts) setK8sCounts(data.counts)
      } catch {
        /* network error: the header shows the clusters alone */
      }
    })()
    return () => { cancelled = true }
  }, [canSeeK8s, reloadTick])

  // Lazily fetch a cluster's node rows the first time its Nodes group is
  // expanded. Cached via k8sNodesFetched; on failure the guard is cleared so a
  // later expand retries. Mirrors the Network section's fetch-on-expand pattern.
  // Nodes are cluster-wide: a project member holds rights in its projects'
  // namespaces only, so its tree lists those namespaces instead (the server
  // answers them already narrowed to its projects).
  const k8sTreeGroup = useCallback(
    (clusterId: string): K8sTreeGroup => (hasPermissionOn('k8s.view', 'k8sCluster', clusterId) ? 'node' : 'namespace'),
    [hasPermissionOn],
  )

  const fetchK8sNodes = useCallback((clusterId: string, kind: K8sTreeGroup) => {
    if (k8sNodesFetched.current.has(clusterId)) return
    k8sNodesFetched.current.add(clusterId)
    setK8sNodes(prev => ({ ...prev, [clusterId]: { kind, items: prev[clusterId]?.kind === kind ? prev[clusterId].items : [], loading: true, error: false } }))
    void (async () => {
      try {
        const res = await fetch(`/api/v1/k8s/clusters/${clusterId}/resources?kind=${kind}`, { cache: 'no-store' })
        if (!res.ok) throw new Error('http')
        const data = (await res.json()) as ListResourcesResult
        if (data.errorCode) throw new Error(data.errorCode)
        setK8sNodes(prev => ({ ...prev, [clusterId]: { kind, items: data.items ?? [], loading: false, error: false } }))
      } catch {
        k8sNodesFetched.current.delete(clusterId)
        setK8sNodes(prev => ({ ...prev, [clusterId]: { kind, items: prev[clusterId]?.kind === kind ? prev[clusterId].items : [], loading: false, error: true } }))
      }
    })()
  }, [])

  // Expanding a cluster reveals (and lazily loads) its nodes, or its namespaces for a project member.
  const toggleK8sCluster = useCallback((clusterId: string) => {
    setK8sExpanded(prev => {
      const next = new Set(prev)
      if (next.has(clusterId)) next.delete(clusterId)
      else { next.add(clusterId); fetchK8sNodes(clusterId, k8sTreeGroup(clusterId)) }
      return next
    })
  }, [fetchK8sNodes, k8sTreeGroup])

  // Fetch a cluster's pods once and bucket them by scheduling node, so each
  // node row can list the pods running on it. Same cache/retry contract as
  // fetchK8sNodes; the whole list is fetched once, not per node.
  const fetchK8sPods = useCallback((clusterId: string) => {
    if (k8sPodsFetched.current.has(clusterId)) return
    k8sPodsFetched.current.add(clusterId)
    setK8sPods(prev => ({ ...prev, [clusterId]: { byNode: prev[clusterId]?.byNode ?? {}, byNamespace: prev[clusterId]?.byNamespace ?? {}, loading: true, error: false, truncated: false } }))
    void (async () => {
      try {
        const res = await fetch(`/api/v1/k8s/clusters/${clusterId}/resources?kind=pod`, { cache: 'no-store' })
        if (!res.ok) throw new Error('http')
        const data = (await res.json()) as ListResourcesResult
        if (data.errorCode) throw new Error(data.errorCode)
        const { byNode, byNamespace } = bucketK8sPods(data.items ?? [])
        setK8sPods(prev => ({ ...prev, [clusterId]: { byNode, byNamespace, loading: false, error: false, truncated: !!data.truncated } }))
      } catch {
        k8sPodsFetched.current.delete(clusterId)
        setK8sPods(prev => ({ ...prev, [clusterId]: { byNode: prev[clusterId]?.byNode ?? {}, byNamespace: prev[clusterId]?.byNamespace ?? {}, loading: false, error: true, truncated: false } }))
      }
    })()
  }, [])

  const toggleK8sNode = useCallback((clusterId: string, nodeName: string) => {
    const key = `${clusterId}/${nodeName}`
    setK8sNodeExpanded(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else { next.add(key); fetchK8sPods(clusterId) }
      return next
    })
  }, [fetchK8sPods])

  // An inventory refresh (reloadTick) invalidates the lazily-loaded K8s child
  // caches: node/pod branches loaded once are otherwise short-circuited by
  // their fetch guards and stay stale after nodes/pods are added or removed.
  // Clear the guards and re-fetch whatever is currently expanded so the tree
  // reflects the refresh live. Skips the initial mount.
  const k8sRefreshMounted = useRef(false)
  useEffect(() => {
    if (!k8sRefreshMounted.current) { k8sRefreshMounted.current = true; return }
    k8sNodesFetched.current.clear()
    k8sPodsFetched.current.clear()
    for (const cid of k8sExpanded) fetchK8sNodes(cid, k8sTreeGroup(cid))
    const podClusters = new Set<string>()
    for (const key of k8sNodeExpanded) podClusters.add(key.slice(0, key.indexOf('/')))
    for (const cid of podClusters) fetchK8sPods(cid)
    // Re-fetch is scoped to reloadTick only; expanded sets are read live.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadTick])

  useEffect(() => {
    if (onOptimisticVmStatusRef) {
      onOptimisticVmStatusRef((connId: string, vmid: string, status: string) => showExpectedVmStatus(connId, vmid, status))
    }
  }, [onOptimisticVmStatusRef, showExpectedVmStatus])

  // Expose optimistic VM tags update function to parent
  useEffect(() => {
    if (onOptimisticVmTagsRef) {
      onOptimisticVmTagsRef((connId: string, vmid: string, tags: string[]) => {
        const tagsStr = tags.join(';')
        setClusters(prev => prev.map(clu => {
          if (clu.connId !== connId) return clu
          let changed = false
          const nodes = clu.nodes.map(n => {
            const vms = n.vms.map(vm => {
              if (String(vm.vmid) !== String(vmid)) return vm
              changed = true
              return { ...vm, tags: tagsStr }
            })
            return changed ? { ...n, vms } : n
          })
          return changed ? { ...clu, nodes } : clu
        }))
      })
    }
  }, [onOptimisticVmTagsRef])

  // Menu contextuel VM
  const [contextMenu, setContextMenu] = useState<VmContextMenu>(null)
  const [actionBusy, setActionBusy] = useState(false)
  const [vmActionConfirm, setVmActionConfirm] = useState<{ action: string; name: string } | null>(null)
  const [vmActionError, setVmActionError] = useState<string | null>(null)
  const [snapshotDialogOpen, setSnapshotDialogOpen] = useState(false)
  const [snapshotName, setSnapshotName] = useState('')
  const [snapshotDesc, setSnapshotDesc] = useState('')
  const [snapshotVmstate, setSnapshotVmstate] = useState(false)
  const [creatingSnapshot, setCreatingSnapshot] = useState(false)
  const [snapshotTarget, setSnapshotTarget] = useState<{ connId: string; type: string; node: string; vmid: string } | null>(null)
  const [snackbar, setSnackbar] = useState<{ open: boolean; message: string; severity: 'success' | 'error' | 'info' | 'warning' }>({ open: false, message: '', severity: 'success' })
  const [backupDialogOpen, setBackupDialogOpen] = useState(false)
  const [backupTarget, setBackupTarget] = useState<{ connId: string; type: string; node: string; vmid: string; name: string } | null>(null)
  const [backupStorages, setBackupStorages] = useState<any[]>([])
  const [backupStorage, setBackupStorage] = useState('')
  const [backupMode, setBackupMode] = useState('snapshot')
  const [backupCompress, setBackupCompress] = useState('zstd')
  const [backupLoading, setBackupLoading] = useState(false)
  const [cloneDialogOpen, setCloneDialogOpen] = useState(false)
  const [cloneTarget, setCloneTarget] = useState<VmContextMenu>(null)

  const handleCloneVm = useCallback(async (params: { targetNode: string; newVmid: number; name: string; targetStorage?: string; format?: string; pool?: string; full: boolean; snapname?: string; ha?: boolean }) => {
    if (!cloneTarget) throw new Error('No VM selected for cloning')

    const payload: Record<string, any> = {
      newid: params.newVmid,
      target: params.targetNode,
      name: params.name || undefined,
      storage: params.targetStorage || undefined,
      format: params.format || undefined,
      pool: params.pool || undefined,
      full: params.full ? 1 : 0,
      snapname: params.snapname || undefined,
      ha: params.ha || undefined,
    }

    const res = await fetch(
      `/api/v1/connections/${encodeURIComponent(cloneTarget.connId)}/guests/${cloneTarget.type}/${encodeURIComponent(cloneTarget.node)}/${encodeURIComponent(cloneTarget.vmid)}/clone`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      }
    )

    if (!res.ok) {
      const err = await res.json().catch(() => ({}))
      throw new Error(err?.error || `HTTP ${res.status}`)
    }

    const json = await res.json()
    const upid = json.data
    if (upid && typeof upid === 'string' && upid.startsWith('UPID:')) {
      void trackTask({
        upid,
        connId: cloneTarget.connId,
        node: cloneTarget.node,
        description: `${params.name || `VM ${cloneTarget.vmid}`}: ${t('vmActions.clone')}`,
        onSuccess: () => { onRefresh?.() },
      })
    } else {
      onRefresh?.()
    }
  }, [cloneTarget, onRefresh, trackTask, t])

  // Convert to template
  const [templateDialogOpen, setTemplateDialogOpen] = useState(false)
  const [templateTarget, setTemplateTarget] = useState<VmContextMenu>(null)
  const [convertingTemplate, setConvertingTemplate] = useState(false)

  const handleConvertToTemplate = useCallback(async () => {
    if (!templateTarget) return

    setConvertingTemplate(true)

    try {
      const res = await fetch(
        `/api/v1/connections/${encodeURIComponent(templateTarget.connId)}/guests/${templateTarget.type}/${encodeURIComponent(templateTarget.node)}/${encodeURIComponent(templateTarget.vmid)}/template`,
        { method: 'POST' }
      )

      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        throw new Error(err?.error || `HTTP ${res.status}`)
      }

      const json = await res.json()
      const upid = json.data

      setTemplateDialogOpen(false)
      setTemplateTarget(null)

      if (upid && typeof upid === 'string' && upid.startsWith('UPID:')) {
        void trackTask({
          upid,
          connId: templateTarget.connId,
          node: templateTarget.node,
          description: `VM ${templateTarget.vmid}: ${t('templates.convertToTemplate')}`,
          onSuccess: () => { onRefresh?.() },
        })
      } else {
        onRefresh?.()
      }
    } catch (e: any) {
      alert(`Error: ${e?.message || e}`)
    } finally {
      setConvertingTemplate(false)
    }
  }, [templateTarget, onRefresh, trackTask, t])

  // Node shell dialog state
  const [shellDialog, setShellDialog] = useState<{ open: boolean; connId: string; node: string; loading: boolean; data: any; error: string | null }>({ open: false, connId: '', node: '', loading: false, data: null, error: null })

  const handleOpenShell = async (connId: string, node: string) => {
    setShellDialog({ open: true, connId, node, loading: true, data: null, error: null })
    try {
      const res = await fetch(`/api/v1/connections/${encodeURIComponent(connId)}/nodes/${encodeURIComponent(node)}/terminal`, { method: 'POST' })
      if (res.ok) {
        const json = await res.json()
        setShellDialog(prev => ({ ...prev, loading: false, data: { ...json.data, node } }))
      } else {
        const err = await res.json().catch(() => ({}))
        setShellDialog(prev => ({ ...prev, loading: false, error: err.error || res.statusText }))
      }
    } catch (e: any) {
      setShellDialog(prev => ({ ...prev, loading: false, error: e.message || 'Connection failed' }))
    }
  }

  const [migrateDialogOpen, setMigrateDialogOpen] = useState(false)
  const [migrateTarget, setMigrateTarget] = useState<VmContextMenu>(null)
  // Menu contextuel Cluster
  const [clusterContextMenu, setClusterContextMenu] = useState<{ mouseX: number; mouseY: number; connId: string; name: string; nodes: { status?: string }[] } | null>(null)

  // Menu contextuel Node (maintenance + bulk actions + shell)
  const [nodeContextMenu, setNodeContextMenu] = useState<NodeContextMenu>(null)
  const [maintenanceBusy, setMaintenanceBusy] = useState(false)
  const [maintenanceTarget, setMaintenanceTarget] = useState<{ connId: string; node: string; maintenance?: string } | null>(null)
  const [maintenanceError, setMaintenanceError] = useState<string | null>(null)

  // Tag management dialog for clusters/nodes
  const [tagDialog, setTagDialog] = useState<{ type: 'connection' | 'host'; entityId: string; connId?: string; node?: string; name: string; nodeStatus?: string; nodeMaintenance?: string; clusterNodes?: { status?: string }[] } | null>(null)
  const [tagDialogTags, setTagDialogTags] = useState<string[]>([])

  const openTagDialog = useCallback((type: 'connection' | 'host', entityId: string, name: string, connId?: string, node?: string, extra?: { nodeStatus?: string; nodeMaintenance?: string; clusterNodes?: { status?: string }[] }) => {
    setTagDialog({ type, entityId, connId, node, name, ...extra })
    setTagDialogTags([])
    // Load current tags
    if (type === 'connection') {
      fetch(`/api/v1/connections/${encodeURIComponent(entityId)}`)
        .then(r => r.ok ? r.json() : null)
        .then(json => {
          const tags = json?.data?.tags
          setTagDialogTags(tags ? String(tags).split(';').filter(Boolean) : [])
        })
        .catch(() => {})
    } else {
      fetch(`/api/v1/hosts?connId=${encodeURIComponent(connId || '')}`)
        .then(r => r.ok ? r.json() : null)
        .then(json => {
          const hosts = json?.data?.hosts || []
          const host = hosts.find((h: any) => h.node === node)
          const tags = host?.managedHost?.tags || host?.tags
          setTagDialogTags(tags ? String(tags).split(';').filter(Boolean) : [])
        })
        .catch(() => {})
    }
  }, [])
  // Bulk action dialog state
  const [bulkActionDialog, setBulkActionDialog] = useState<{
    open: boolean
    action: 'start-all' | 'shutdown-all' | 'migrate-all' | null
    connId: string
    node: string
    targetNode: string
  }>({ open: false, action: null, connId: '', node: '', targetNode: '' })

  const [unlocking, setUnlocking] = useState(false)
  const [unlockErrorDialog, setUnlockErrorDialog] = useState<{
    open: boolean
    error: string
    hint?: string
  }>({ open: false, error: '' })

  // Handler pour unlock une VM
  const handleUnlock = async () => {
    if (!contextMenu) return
    
    const { connId, node, type, vmid } = contextMenu
    
    setUnlocking(true)
    setActionBusy(true)
    
    try {
      // D'abord vérifier si la VM est verrouillée
      const checkRes = await fetch(
        `/api/v1/connections/${encodeURIComponent(connId)}/guests/${type}/${encodeURIComponent(node)}/${encodeURIComponent(vmid)}/unlock`
      )
      
      if (checkRes.ok) {
        const checkData = await checkRes.json()
        if (!checkData.data?.locked) {
          setUnlockErrorDialog({
            open: true,
            error: t('inventory.vmNotLocked')
          })
          handleCloseContextMenu()
          return
        }
      }
      
      // Procéder au unlock
      const res = await fetch(
        `/api/v1/connections/${encodeURIComponent(connId)}/guests/${type}/${encodeURIComponent(node)}/${encodeURIComponent(vmid)}/unlock`,
        { method: 'POST' }
      )
      
      if (res.ok) {
        const data = await res.json()
        if (data.data?.unlocked) {
          // The lock is all that changed: the live deltas carry it (#125),
          // no need to read the whole inventory again.
          fetch('/api/v1/inventory/poll', { method: 'POST' }).catch(() => {})
        }
      } else {
        const err = await res.json().catch(() => ({}))
        setUnlockErrorDialog({
          open: true,
          error: err?.error || res.statusText,
          hint: err?.hint
        })
      }
    } catch (e: any) {
      setUnlockErrorDialog({
        open: true,
        error: e.message || String(e)
      })
    } finally {
      setUnlocking(false)
      setActionBusy(false)
      handleCloseContextMenu()
    }
  }

  const handleContextMenu = (
    event: React.MouseEvent,
    connId: string,
    node: string,
    type: string,
    vmid: string,
    name: string,
    status?: string,
    isCluster?: boolean,
    template?: boolean,
    sshEnabled?: boolean
  ) => {
    event.preventDefault()
    event.stopPropagation()
    setContextMenu({
      mouseX: event.clientX,
      mouseY: event.clientY,
      connId,
      node,
      type,
      vmid,
      name,
      status,
      isCluster: !!isCluster,
      template: !!template,
      sshEnabled: !!sshEnabled
    })
  }

  const handleCloseContextMenu = () => {
    setContextMenu(null)
  }

  const handleNodeContextMenu = (
    event: React.MouseEvent,
    connId: string,
    node: string,
    maintenance?: string,
    sshEnabled?: boolean
  ) => {
    event.preventDefault()
    event.stopPropagation()
    setNodeContextMenu({
      mouseX: event.clientX,
      mouseY: event.clientY,
      connId,
      node,
      maintenance,
      sshEnabled,
    })
  }

  const handleCloseNodeContextMenu = () => {
    setNodeContextMenu(null)
  }

  const handleMaintenanceClick = () => {
    if (!nodeContextMenu) return
    const { connId, node, maintenance } = nodeContextMenu
    setMaintenanceTarget({ connId, node, maintenance })
    setMaintenanceError(null)
    handleCloseNodeContextMenu()
  }

  // Exit maintenance, or enter it WITHOUT evacuating (the drain dialog's
  // "maintenance only" switch). Entering with evacuation is a host drain run
  // by the orchestrator, see HostDrainDialog (#248).
  const handleMaintenanceConfirm = async (): Promise<boolean> => {
    if (!maintenanceTarget) return false
    const { connId, node, maintenance } = maintenanceTarget
    const entering = !maintenance

    setMaintenanceBusy(true)
    setMaintenanceError(null)
    try {
      const res = await fetch(
        `/api/v1/connections/${encodeURIComponent(connId)}/nodes/${encodeURIComponent(node)}/maintenance`,
        { method: entering ? 'POST' : 'DELETE' }
      )
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        setMaintenanceError(data?.error || res.statusText)
        return false
      }
      setMaintenanceTarget(null)
      setReloadTick(x => x + 1)
      // The refresh above usually still reads the previous hastate: reload
      // once Proxmox HA has applied the change.
      void waitForNodeMaintenance(connId, node, entering).then(() => setReloadTick(x => x + 1))
      return true
    } catch (e: any) {
      setMaintenanceError(e?.message || t('inventory.unknownError'))
      return false
    } finally {
      setMaintenanceBusy(false)
    }
  }

  // Helper: get VMs for a node from clusters data
  const getNodeVms = useCallback((connId: string, nodeName: string) => {
    for (const c of clusters) {
      if (c.connId === connId) {
        const n = c.nodes.find(nd => nd.node === nodeName)
        return (n?.vms || []).filter(v => !v.template)
      }
    }
    return []
  }, [clusters])

  // Helper: get other nodes in the same cluster
  const getOtherNodes = useCallback((connId: string, nodeName: string) => {
    for (const c of clusters) {
      if (c.connId === connId) {
        return c.nodes.filter(n => n.node !== nodeName && n.status === 'online').map(n => n.node)
      }
    }
    return []
  }, [clusters])

  // Bulk action handlers
  const handleBulkActionClick = (action: 'start-all' | 'shutdown-all' | 'migrate-all') => {
    if (!nodeContextMenu) return
    const { connId, node } = nodeContextMenu
    setBulkActionDialog({ open: true, action, connId, node, targetNode: '' })
    handleCloseNodeContextMenu()
  }

  const handleBulkActionConfirm = async () => {
    const { action, connId, node } = bulkActionDialog
    if (!action) return

    const vms = getNodeVms(connId, node)
    let vmsToProcess: typeof vms = []
    let apiAction: BulkPowerAction = 'start'
    let description = ''

    switch (action) {
      case 'start-all':
        vmsToProcess = vms.filter(v => v.status === 'stopped')
        apiAction = 'start'
        description = t('bulkActions.startingVms')
        break
      case 'shutdown-all':
        vmsToProcess = vms.filter(v => v.status === 'running')
        apiAction = 'shutdown'
        description = t('bulkActions.stoppingVms')
        break
      case 'migrate-all':
        // Handled by HostDrainDialog (#248): never reaches this path.
        return
    }

    if (vmsToProcess.length === 0) {
      setBulkActionDialog({ open: false, action: null, connId: '', node: '', targetNode: '' })
      return
    }

    // The batch runs until its last task ends (roadmap#197): the dialog closes
    // at once and the verdict comes as a snackbar, as in the host view.
    setBulkActionDialog({ open: false, action: null, connId: '', node: '', targetNode: '' })
    setSnackbar({ open: true, message: `${description} (${vmsToProcess.length})...`, severity: 'info' })

    // Every refused guest is counted, at most N tasks per host at a time.
    const outcome = await runBulkGuestPower(
      vmsToProcess.map(vm => ({ connId, node, type: vm.type, vmid: vm.vmid })),
      apiAction,
      { perNode: readPerNodePreference() },
    )

    setSnackbar({ open: true, message: bulkPowerMessage(outcome, description, t), severity: bulkPowerSeverity(outcome) })
    // Trigger immediate SSE poll — tree will be updated via persistent EventSource
    if (outcome.success > 0) setTimeout(() => fetch('/api/v1/inventory/poll', { method: 'POST' }).catch(() => {}), 2000)
  }

  // Exécuter une action sur la VM
  const handleVmAction = async (action: string) => {
    if (!contextMenu) return

    const { name } = contextMenu

    // Confirmation pour les actions destructives via MUI Dialog
    if (['shutdown', 'stop', 'suspend', 'hibernate', 'reboot', 'reset'].includes(action)) {
      setVmActionConfirm({ action, name })
      return
    }

    await executeVmAction(action)
  }

  const executeVmAction = async (action: string) => {
    if (!contextMenu) return

    const { connId, node, type, vmid } = contextMenu

    setActionBusy(true)
    setVmActionConfirm(null)

    try {
      // A paused VM must be resumed, not started; 'pause' maps to PVE suspend.
      const effectiveAction = resolveVmPowerAction(action, contextMenu.status)
      // hibernate = suspend to disk via PVE
      const pveAction = effectiveAction === 'hibernate' ? 'suspend' : effectiveAction
      const url = `/api/v1/connections/${encodeURIComponent(connId)}/guests/${type}/${encodeURIComponent(node)}/${encodeURIComponent(vmid)}/${pveAction}`
      const res = await fetch(url, { method: 'POST' })

      if (!res.ok) {
        const err = await res.json().catch(() => ({}))

        throw new Error(err?.error || `HTTP ${res.status}`)
      }

      // Optimistic update — reflect expected status immediately in the tree
      const optimisticStatus: Record<string, string> = {
        start: 'running',
        stop: 'stopped',
        shutdown: 'stopped',
        reboot: 'running',
        reset: 'running',
        suspend: 'paused',
        hibernate: 'stopped',
        resume: 'running',
      }
      const newStatus = optimisticStatus[effectiveAction]
      if (newStatus) showExpectedVmStatus(connId, String(vmid), newStatus, type)

      // Also trigger SSE poll for full data sync
      fetch('/api/v1/inventory/poll', { method: 'POST' }).catch(() => {})
      setSnackbar({ open: true, message: `${effectiveAction.charAt(0).toUpperCase() + effectiveAction.slice(1)} — ${contextMenu.name}`, severity: 'success' })
    } catch (e: any) {
      setVmActionError(`${t('common.error')} (${action}): ${e?.message || e}`)
    } finally {
      setActionBusy(false)
      handleCloseContextMenu()
    }
  }

  // Prendre un snapshot
  const handleTakeSnapshot = () => {
    if (!contextMenu) return
    setSnapshotTarget({ connId: contextMenu.connId, type: contextMenu.type, node: contextMenu.node, vmid: contextMenu.vmid })
    setSnapshotName('')
    setSnapshotDesc('')
    setSnapshotVmstate(false)
    setSnapshotDialogOpen(true)
    handleCloseContextMenu()
  }

  const executeSnapshot = async () => {
    if (!snapshotTarget) return

    setCreatingSnapshot(true)

    try {
      const vmKey = `${snapshotTarget.connId}:${snapshotTarget.type}:${snapshotTarget.node}:${snapshotTarget.vmid}`
      const res = await fetch(`/api/v1/guests/${encodeURIComponent(vmKey)}/snapshots`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: snapshotName, description: snapshotDesc, vmstate: snapshotVmstate })
      })

      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        throw new Error(err?.error || `HTTP ${res.status}`)
      }

      setSnapshotDialogOpen(false)
      setSnapshotTarget(null)
      // Only the guest's lock moves in the tree, and the live deltas carry it
      // (#125): poll once the task has taken the lock, no full reload.
      setTimeout(() => fetch('/api/v1/inventory/poll', { method: 'POST' }).catch(() => {}), 2000)
      setSnackbar({ open: true, message: t('inventory.snapshotCreated'), severity: 'success' })
    } catch (e: any) {
      setVmActionError(`${t('common.error')} (snapshot): ${e?.message || e}`)
    } finally {
      setCreatingSnapshot(false)
    }
  }

  // Lancer un backup maintenant
  const handleBackupNow = async () => {
    if (!contextMenu) return
    const { connId, node, type, vmid, name } = contextMenu

    setBackupTarget({ connId, type, node, vmid, name })
    setBackupStorage('')
    setBackupMode('snapshot')
    setBackupCompress('zstd')
    setBackupStorages([])
    setBackupDialogOpen(true)
    handleCloseContextMenu()

    // Fetch available backup storages
    try {
      const res = await fetch(`/api/v1/connections/${encodeURIComponent(connId)}/nodes/${encodeURIComponent(node)}/storages?content=backup`)
      const data = await res.json()

      if (data?.data?.length) {
        setBackupStorages(data.data)
        setBackupStorage(data.data[0].storage)
      }
    } catch { /* ignore */ }
  }

  const executeBackupNow = async () => {
    if (!backupTarget || !backupStorage) return

    setBackupLoading(true)

    try {
      const res = await fetch(`/api/v1/connections/${encodeURIComponent(backupTarget.connId)}/nodes/${encodeURIComponent(backupTarget.node)}/vzdump`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ vmid: Number(backupTarget.vmid), storage: backupStorage, mode: backupMode, compress: backupCompress })
      })

      if (!res.ok) {
        const err = await res.json().catch(() => ({}))
        throw new Error(err?.error || `HTTP ${res.status}`)
      }

      setBackupDialogOpen(false)
      setBackupTarget(null)
      // Same as a snapshot: the backup lock reaches the tree through the live deltas.
      setTimeout(() => fetch('/api/v1/inventory/poll', { method: 'POST' }).catch(() => {}), 2000)
      setSnackbar({ open: true, message: `${t('inventory.backupStarted')} — ${backupTarget.name}`, severity: 'success' })
    } catch (e: any) {
      setVmActionError(`${t('common.error')} (backup): ${e?.message || e}`)
    } finally {
      setBackupLoading(false)
    }
  }

  // Ouvrir la console (depuis le menu contextuel)
  const handleOpenConsole = () => {
    if (!contextMenu) return
    const { connId, node, type, vmid } = contextMenu
    openConsoleWindow(connId, node, type, vmid)
    handleCloseContextMenu()
  }

  // Ouvrir la console (appel direct, ex: double-clic)
  const openConsoleWindow = (connId: string, node: string, type: string, vmid: string) => {
    openConsole({ connId, type: guestType(type), node, vmid: String(vmid) })
  }

  // Actions non implémentées (placeholder)

  // Charger les favoris (mode local seulement)
  const loadFavorites = async () => {
    try {
      const res = await fetch('/api/v1/favorites')

      if (res.ok) {
        const json = await res.json()
        const favSet = new Set<string>((json.data || []).map((f: any) => f.vm_key))

        setLocalFavorites(favSet)
      }
    } catch (e) {
      console.error('Error loading favorites:', e)
    }
  }

  // Ajouter/Supprimer un favori
  const toggleFavorite = async (connId: string, node: string, vmType: string, vmid: string | number, vmName?: string) => {
    // Si la prop onToggleFavorite est fournie, l'utiliser
    if (onToggleFavorite) {
      onToggleFavorite({ connId, node, type: vmType, vmid, name: vmName })
      
return
    }
    
    // Sinon, gérer localement (fallback)
    const vmKey = `${connId}:${node}:${vmType}:${vmid}`
    const isFav = favorites.has(vmKey)
    
    try {
      if (isFav) {
        // Supprimer
        const res = await fetch(`/api/v1/favorites?vmKey=${encodeURIComponent(vmKey)}`, {
          method: 'DELETE'
        })

        if (res.ok) {
          setLocalFavorites(prev => {
            const next = new Set(prev)

            next.delete(vmKey)
            
return next
          })
        }
      } else {
        // Ajouter
        const res = await fetch('/api/v1/favorites', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            connectionId: connId,
            node,
            vmType,
            vmid,
            vmName
          })
        })

        if (res.ok) {
          setLocalFavorites(prev => new Set(prev).add(vmKey))
        }
      }
    } catch (e) {
      console.error('Error toggling favorite:', e)
    }
  }

  // Charger les favoris au mount (seulement si pas de prop favorites)
  useEffect(() => {
    if (!propFavorites) {
      void loadFavorites()
    }
  }, [propFavorites])

  // Helper: convert raw cluster from API into TreeCluster
  const mapClusterToTree = useCallback((cluster: any): TreeCluster => ({
    connId: cluster.id,
    name: cluster.name || cluster.id,
    isCluster: cluster.isCluster,
    cephHealth: cluster.cephHealth,
    sshEnabled: cluster.sshEnabled,
    pools: (cluster.pools || [])
      .map((p: any) => (typeof p === 'string' ? p : p?.poolid))
      .filter((poolid: any): poolid is string => typeof poolid === 'string' && poolid !== ''),
    poolComments: Object.fromEntries((cluster.pools || [])
      .filter((p: any) => typeof p?.poolid === 'string' && typeof p?.comment === 'string' && p.comment !== '')
      .map((p: any) => [p.poolid, p.comment])),
    nodes: (cluster.nodes || []).map((node: any) => ({
      node: node.node,
      status: node.status,
      ip: node.ip,
      maintenance: node.maintenance,
      cpu: node.cpu,
      mem: node.mem,
      maxmem: node.maxmem,
      vms: (node.guests || []).map((guest: any) => ({
        type: String(guest.type || 'qemu'),
        vmid: String(guest.vmid),
        name: guest.name || `${guest.type}:${guest.vmid}`,
        status: guest.status,
        cpu: guest.cpu,
        maxcpu: guest.maxcpu,
        mem: guest.mem,
        maxmem: guest.maxmem,
        disk: guest.disk,
        maxdisk: guest.maxdisk,
        diskTotal: guest.diskTotal,
        pool: guest.pool || null,
        tags: guest.tags || null,
        template: guest.template === 1 || guest.template === true,
        hastate: guest.hastate,
        hagroup: guest.hagroup,
        lock: guest.lock,
      }))
    }))
  }), [])

  // Helper: convert raw PBS from API into TreePbsServer
  const mapPbsToTree = useCallback((pbs: any): TreePbsServer => ({
    connId: pbs.id,
    name: pbs.name || pbs.id,
    status: pbs.status || 'offline',
    version: pbs.version,
    uptime: pbs.uptime,
    datastores: (pbs.datastores || []).map((ds: any) => ({
      name: ds.name,
      path: ds.path,
      comment: ds.comment,
      total: ds.total || 0,
      used: ds.used || 0,
      available: ds.available || 0,
      usagePercent: ds.usagePercent || 0,
      backupCount: ds.backupCount || 0,
      vmCount: ds.vmCount || 0,
      ctCount: ds.ctCount || 0,
      hostCount: ds.hostCount || 0,
    })),
    stats: pbs.stats || { totalSize: 0, totalUsed: 0, datastoreCount: 0, backupCount: 0 }
  }), [])

  // Sort clusters: multi-node first, then alphabetical
  const sortClusters = useCallback((arr: TreeCluster[]) => {
    return [...arr].sort((a, b) => {
      if (a.isCluster && !b.isCluster) return -1
      if (!a.isCluster && b.isCluster) return 1
      return a.name.localeCompare(b.name)
    })
  }, [])

  useEffect(() => {
    if (rbacLoading) return
    if (!proxmoxReadable) {
      setError(null)
      setClusters([])
      setLoading(false)
      setInventoryLoaded(true)
      return
    }
    let alive = true
    let eventSource: EventSource | null = null

    function loadStream() {
      setError(null)

      const url = reloadTick > 0 ? '/api/v1/inventory/stream?refresh=true' : '/api/v1/inventory/stream'
      eventSource = new EventSource(url)

      let gotFirstData = false
      // Accumulate streamed data — update state progressively on first load,
      // or replace all at once on refresh to avoid flicker
      const isRefresh = reloadTick > 0
      const accClusters: TreeCluster[] = []
      const accPbs: TreePbsServer[] = []
      const accStorages: TreeClusterStorage[] = []

      setRefreshing(isRefresh)

      if (!isRefresh) {
        setClusters([])
        setPbsServers([])
        setExternalHypervisors([])
        setClusterStorages([])
        setLoading(true)
        setInventoryLoaded(false)
      }

      eventSource.addEventListener('cluster', (e) => {
        if (!alive) return
        try {
          const cluster = JSON.parse(e.data)
          const tree = mapClusterToTree(cluster)
          accClusters.push(tree)
          if (!gotFirstData) { gotFirstData = true; setLoading(false) }
          // On first load, update progressively so user sees items appear
          if (!isRefresh) setClusters(sortClusters([...accClusters]))
        } catch { /* ignore malformed event */ }
      })

      eventSource.addEventListener('pbs', (e) => {
        if (!alive) return
        try {
          const pbs = JSON.parse(e.data)
          const tree = mapPbsToTree(pbs)
          accPbs.push(tree)
          if (!gotFirstData) { gotFirstData = true; setLoading(false) }
          if (!isRefresh) setPbsServers([...accPbs].sort((a, b) => a.name.localeCompare(b.name)))
        } catch { /* ignore */ }
      })

      eventSource.addEventListener('storage', (e) => {
        if (!alive) return
        try {
          const storageData: TreeClusterStorage = JSON.parse(e.data)
          accStorages.push(storageData)
          if (!isRefresh) setClusterStorages([...accStorages].sort((a, b) => a.connName.localeCompare(b.connName)))
        } catch { /* ignore */ }
      })

      eventSource.addEventListener('external', (e) => {
        if (!alive) return
        try {
          const externalData = JSON.parse(e.data)
          // Mark every external connection as "loading VMs" immediately. This
          // drives the spinner in the tree so the user sees an indicator while
          // the 5s defer + SOAP/API fetch runs — without it the connection row
          // sits silent for up to ~15s (5s defer + SOAP login + listVms +
          // inventory path resolution for vCenter) with no feedback.
          const extTypes = new Set(['vmware', 'xcpng', 'hyperv', 'nutanix'])
          const withLoadingFlag = (externalData || []).map((h: any) =>
            extTypes.has(h.type) ? { ...h, vmsLoading: true } : h,
          )
          setExternalHypervisors(withLoadingFlag)

          // Defer external VM fetches to avoid competing with critical-path requests at startup.
          // The tree renders immediately with connection info; VMs appear after the defer.
          const extConns = (externalData || []).filter((h: any) => extTypes.has(h.type))
          if (extConns.length > 0) {
            setTimeout(() => {
              if (!alive) return
              // IMPORTANT: do NOT use Promise.all here. Promise.all waits for EVERY
              // fetch to settle before handing back control, so a single unreachable
              // hypervisor (Nutanix/Hyper-V/XCP-ng with a dead host) would stall the
              // "loading VMs…" state on every OTHER connection (including the one
              // that's actually working) for the full timeout window. Instead fire
              // each fetch independently and clear its own loading flag when it
              // resolves — the working connections pop their VMs immediately, the
              // broken ones stay spinning until their own timeout hits.
              for (const conn of extConns) {
                const controller = new AbortController()
                const vmFetchTimeoutMs = externalVmFetchTimeoutMs(conn.type)
                const timeoutId = setTimeout(() => controller.abort(), vmFetchTimeoutMs)
                const apiPrefix = conn.type === 'xcpng' ? 'xcpng' : conn.type === 'hyperv' ? 'hyperv' : conn.type === 'nutanix' ? 'nutanix' : 'vmware'
                void (async () => {
                  let vms: any[] = []
                  let loadError: string | undefined
                  try {
                    const vmRes = await fetch(`/api/v1/${apiPrefix}/${encodeURIComponent(conn.id)}/vms`, {
                      signal: controller.signal,
                    })
                    if (vmRes.ok) {
                      const vmJson = await vmRes.json()
                      vms = Array.isArray(vmJson?.data) ? vmJson.data : (vmJson?.data?.vms || [])
                    } else {
                      loadError = await describeVmLoadFailure(vmRes)
                    }
                  } catch (err: any) {
                    loadError = err?.name === 'AbortError'
                      ? describeVmLoadTimeout(vmFetchTimeoutMs)
                      : err?.message || 'fetch failed'
                  } finally {
                    clearTimeout(timeoutId)
                  }
                  if (!alive) return
                  // Narrow update: only flip the state for this single connection;
                  // leaves every other connection's loading/vms untouched so they
                  // stream in as their own fetches settle.
                  setExternalHypervisors((prev: any[]) =>
                    prev.map((h: any) =>
                      h.id === conn.id
                        ? { ...h, vms, vmsLoading: false, vmsLoadError: loadError }
                        : h,
                    ),
                  )
                })()
              }
            }, 5000)
          }
        } catch { /* ignore */ }
      })

      eventSource.addEventListener('done', () => {
        if (!alive) return
        setRefreshing(false)
        if (!gotFirstData) setLoading(false)
        setInventoryLoaded(true)
        // On refresh, swap all data at once to avoid flicker
        if (isRefresh) {
          setClusters(sortClusters([...accClusters]))
          setPbsServers([...accPbs].sort((a, b) => a.name.localeCompare(b.name)))
          setClusterStorages([...accStorages].sort((a, b) => a.connName.localeCompare(b.connName)))
        }
        eventSource?.close()
        eventSource = null
      })

      eventSource.addEventListener('error', (e) => {
        if (!alive) return
        setRefreshing(false)
        try {
          const err = JSON.parse((e as any).data || '{}')
          setError(err.message || 'Connection error')
          if (!gotFirstData) setLoading(false)
        } catch {
          if (!gotFirstData) {
            setError('Failed to load inventory')
            setLoading(false)
          }
        }
        eventSource?.close()
        eventSource = null
      })
    }

    loadStream()

    return () => {
      alive = false
      eventSource?.close()
      eventSource = null
    }
  }, [reloadTick, mapClusterToTree, mapPbsToTree, sortClusters, rbacLoading, proxmoxReadable])

  // ---------- Persistent SSE for real-time updates ----------
  useEffect(() => {
    if (rbacLoading || !proxmoxReadable) return
    let alive = true
    let es: EventSource | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null

    function connect() {
      if (!alive) return
      es = new EventSource('/api/v1/inventory/events')

      // One message per poll cycle carrying every delta (vm:update,
      // node:update, vm:added, vm:removed), applied to the tree in a single
      // pass: one state update per cycle instead of one per delta, each of
      // which used to walk the whole tree.
      es.addEventListener('batch', (e) => {
        if (!alive) return
        try {
          const parsed = JSON.parse(e.data)
          if (!Array.isArray(parsed) || parsed.length === 0) return
          const events = holdExpectedStatuses(parsed)
          setClusters(prev => applyInventoryEvents(prev, events))
        } catch { /* ignore */ }
      })

      // Reconnect on error (network drop, server restart)
      es.onerror = () => {
        es?.close()
        es = null
        if (alive) {
          reconnectTimer = setTimeout(connect, 5000)
        }
      }
    }

    // Start after a short delay to let the initial stream load finish first
    const startTimer = setTimeout(connect, 3000)

    // Pause SSE when tab is hidden, reconnect when visible
    function onVisChange() {
      if (!alive) return
      if (document.visibilityState === 'visible') {
        if (!es) connect()
      } else {
        es?.close()
        es = null
        if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null }
      }
    }

    document.addEventListener('visibilitychange', onVisChange)

    return () => {
      alive = false
      clearTimeout(startTimer)
      if (reconnectTimer) clearTimeout(reconnectTimer)
      document.removeEventListener('visibilitychange', onVisChange)
      es?.close()
      es = null
    }
  }, [holdExpectedStatuses, rbacLoading, proxmoxReadable])

  const selectedItemId = selected ? itemKey(selected) : undefined

  // État de recherche (debounced)
  const [searchInput, setSearchInput] = useState('')
  const [search, setSearch] = useState('')

  // #666: reveal each guest's PVE node in the flat lists while a search
  // filter is active — provider/MSP only, vDC tenants never see node names
  // (same gate as the detail-header node chip in InventoryDetails).
  const showNodeCaption = isFullClusterView && search.trim().length > 0

  // Node status for the flat-list captions (NodeIcon pastille) — keyed like
  // hostsList entries, from the same clusters data.
  const nodeStatusByKey = useMemo(() => {
    const m = new Map<string, string | undefined>()
    clusters.forEach(clu => {
      clu.nodes.forEach(n => m.set(`${clu.connId}:${n.node}`, n.status))
    })
    return m
  }, [clusters])

  // Clusters that are genuinely single-node (standalone host, or tenant
  // scoped to one node) — the tree flattens only those. A multi-node
  // cluster reduced to one visible node by the search filter keeps its
  // full cluster → node → VM hierarchy.
  const singleNodeConnIds = useMemo(
    () => new Set(clusters.filter(c => c.nodes.length === 1).map(c => c.connId)),
    [clusters]
  )

  useEffect(() => {
    const timer = setTimeout(() => setSearch(searchInput), 300)
    return () => clearTimeout(timer)
  }, [searchInput])

  // Filtrer les clusters/nodes/vms selon la recherche
  const filteredClusters = useMemo(() => {
    const q = search.trim().toLowerCase()

    if (!q) return clusters

    return clusters
      .map(clu => {
        // Vérifier si le cluster match
        const clusterMatches = clu.name.toLowerCase().includes(q)

        // Filtrer les nodes et VMs
        const filteredNodes = clu.nodes
          .map(n => {
            // Vérifier si le node match
            const nodeMatches = n.node.toLowerCase().includes(q)

            // Filtrer les VMs qui matchent (nom, vmid, type ou tag, #937)
            const filteredVms = n.vms.filter(vm => guestMatchesSearch(vm, q))

            // Garder le node si lui-même match OU si des VMs matchent
            if (nodeMatches || filteredVms.length > 0) {
              return {
                ...n,

                // Si le node match, garder toutes les VMs, sinon seulement celles filtrées
                vms: nodeMatches ? n.vms : filteredVms
              }
            }

            
return null
          })
          .filter((n): n is NonNullable<typeof n> => n !== null)

        // Garder le cluster si lui-même match OU si des nodes matchent
        if (clusterMatches || filteredNodes.length > 0) {
          return {
            ...clu,

            // Si le cluster match, garder tous les nodes, sinon seulement ceux filtrés
            nodes: clusterMatches ? clu.nodes : filteredNodes
          }
        }

        
return null
      })
      .filter((clu): clu is NonNullable<typeof clu> => clu !== null)
  }, [clusters, search])

  // Guests of each node in the order picked in the toolbar (#1373)
  const treeClusters = useMemo(() => sortClusterGuests(filteredClusters, guestSort), [filteredClusters, guestSort])

  // Calculer les items à expand automatiquement lors d'une recherche
  const expandedItems = useMemo(() => {
    if (!search.trim()) return []
    
    const items: string[] = []

    filteredClusters.forEach(clu => {
      items.push(`cluster:${clu.connId}`)
      clu.nodes.forEach(n => {
        items.push(`node:${clu.connId}:${n.node}`)
      })
    })

return items
  }, [filteredClusters, search])

  // Expand/Collapse all for tree mode
  const expandAll = useCallback(() => {
    programmaticExpand.current = true
    const items: string[] = []
    clusters.forEach(clu => {
      items.push(`cluster:${clu.connId}`)
      clu.nodes.forEach(n => items.push(`node:${clu.connId}:${n.node}`))
    })
    setManualExpandedItems(items)
    requestAnimationFrame(() => { programmaticExpand.current = false })

    // Open all section headers
    setCollapsedSections(new Set())

    // Expand all Storage tree items. The Storage section is flat (no cluster
    // wrapper, matches native Proxmox VE layout), so only `storage-node:` itemIds
    // are expandable branches. The previous `storage-cluster:` entries pointed
    // at TreeItems that no longer exist and were silently ignored by MUI; the
    // `cs.isCluster` gate also kept standalone-host storages collapsed even
    // though the per-node branches are rendered for them too.
    const storageItems: string[] = []
    clusterStorages.forEach(cs => {
      cs.nodes.filter(n => n.storages.length > 0).forEach(n => {
        storageItems.push(`storage-node:${cs.connId}:${n.node}`)
      })
    })
    setStorageExpandedItems(storageItems)

    // Expand all Backup (PBS) tree items
    const backupItems: string[] = []
    pbsServers.forEach(pbs => {
      backupItems.push(`pbs:${pbs.connId}`)
    })
    setBackupExpandedItems(backupItems)

    // Expand all Migration tree items, including the per-ESXi-host grouping
    // that shows up under vCenter connections (itemId pattern `exthost:<connId>:<host>`).
    // Without this, "Expand all" would open connections but leave VMs hidden inside
    // collapsed host groups on vCenter sources.
    const migrationItems: string[] = []
    externalHypervisors.forEach(h => {
      migrationItems.push(`ext-type:${h.type}`)
      migrationItems.push(`ext:${h.id}`)
      const hostsSeen = new Set<string>()
      for (const vm of (h as any).vms || []) {
        const host = (vm as any).vcenterHost
        if (host && !hostsSeen.has(host)) {
          hostsSeen.add(host)
          migrationItems.push(`exthost:${h.id}:${host}`)
        }
      }
    })
    setMigrationExpandedItems(migrationItems)

    // Expand Network section + trigger fetch if needed
    setExpandedNetSections(new Set(['network']))
    expandNetworkOnLoadRef.current = true
    if (!networkFetchedRef.current) {
      networkFetchedRef.current = true
      fetchNetworksRef.current?.()
    } else {
      // Data already loaded — expand now
      expandNetworkTreeItemsRef.current()
    }
  }, [clusters, clusterStorages, pbsServers, externalHypervisors])

  const collapseAll = useCallback(() => {
    programmaticExpand.current = true
    setManualExpandedItems([])
    requestAnimationFrame(() => { programmaticExpand.current = false })

    // Close the four main section headers too. `expandAll` opens them via
    // `setCollapsedSections(new Set())`; without the symmetric close here,
    // collapse-all would leave PROXMOX VE / STORAGE / BACKUP / MIGRATION
    // headers visually open while their children are empty.
    setCollapsedSections(new Set(['pve', 'storage', 'pbs', 'migrate-ext']))

    // Collapse all sub-section tree items
    setStorageExpandedItems([])
    setBackupExpandedItems([])
    setMigrationExpandedItems([])
    setExpandedNetSections(new Set())
    setNetworkTreeExpandedItems([])
    expandNetworkOnLoadRef.current = false
  }, [])

  // Expand/Collapse all for grouped modes (hosts, pools, tags)
  const expandAllSections = useCallback(() => {
    setCollapsedSections(new Set())
  }, [])

  const collapseAllSections = useCallback((keys: string[]) => {
    setCollapsedSections(new Set(keys))
  }, [])

  // Liste plate de toutes les VMs (pour le mode 'vms')
  const allVms = useMemo(() => {
    const vms: { 
      connId: string
      connName: string
      node: string
      type: string
      vmid: string
      name: string
      status?: string
      cpu?: number
      maxcpu?: number
      mem?: number
      maxmem?: number
      disk?: number
      maxdisk?: number
      diskTotal?: number
      uptime?: number
      pool?: string | null
      tags?: string | null
      isCluster: boolean
      template?: boolean
      hastate?: string
      hagroup?: string
      lock?: string
      sshEnabled?: boolean
    }[] = []

    clusters.forEach(clu => {
      clu.nodes.forEach(n => {
        n.vms.forEach(vm => {
          vms.push({
            connId: clu.connId,
            connName: clu.name,
            node: n.node,
            type: vm.type,
            vmid: vm.vmid,
            name: vm.name,
            status: vm.status,
            cpu: vm.cpu,
            maxcpu: vm.maxcpu,
            mem: vm.mem,
            maxmem: vm.maxmem,
            disk: vm.disk,
            maxdisk: vm.maxdisk,
            diskTotal: vm.diskTotal,
            uptime: vm.uptime,
            pool: vm.pool,
            tags: vm.tags,
            isCluster: clu.isCluster,
            template: vm.template,
            hastate: vm.hastate,
            hagroup: vm.hagroup,
            lock: vm.lock,
            sshEnabled: clu.sshEnabled
          })
        })
      })
    })
    
    // Trier par nom
    vms.sort((a, b) => a.name.localeCompare(b.name))
    
return vms
  }, [clusters])

  // Filtrer les VMs selon la recherche
  const filteredVms = useMemo(() => {
    const q = search.trim().toLowerCase()

    if (!q) return allVms
    
    return allVms.filter(vm =>
      guestMatchesSearch(vm, q) ||
      vm.node.toLowerCase().includes(q) ||
      vm.connName.toLowerCase().includes(q) ||
      (vm.pool && vm.pool.toLowerCase().includes(q))
    )
  }, [allVms, search])

  // VMs sans templates (pour affichage dans les modes vms, hosts, pools, tags)
  const displayVms = useMemo(() => {
    return filteredVms.filter(vm => !vm.template)
  }, [filteredVms])

  // Notifier le parent quand les VMs filtrées changent
  useEffect(() => {
    if (onAllVmsChange) {
      onAllVmsChange(filteredVms.map(vm => ({
        connId: vm.connId,
        connName: vm.connName,
        node: vm.node,
        type: vm.type as 'qemu' | 'lxc',
        vmid: vm.vmid,
        name: vm.name,
        status: vm.status,
        cpu: vm.cpu,
        maxcpu: vm.maxcpu,
        mem: vm.mem,
        maxmem: vm.maxmem,
        disk: vm.disk,
        maxdisk: vm.maxdisk,
        diskTotal: vm.diskTotal,
        uptime: vm.uptime,
        tags: vm.tags?.split(';').filter(Boolean),
        pool: vm.pool,
        template: vm.template,
        hastate: vm.hastate,
        hagroup: vm.hagroup,
        lock: vm.lock,
        isCluster: vm.isCluster,
      })))
    }
  }, [filteredVms, onAllVmsChange])

  // Liste des hôtes uniques avec leurs VMs (filtrées, sans templates)
  // Inclut aussi les nœuds sans VM depuis filteredClusters
  const hostsList = useMemo(() => {
    const hostsMap = new Map<string, { node: string; connName: string; status: string; cpu?: number; mem?: number; maxmem?: number; vms: typeof displayVms }>()

    // D'abord, ajouter tous les nœuds depuis les clusters (y compris ceux sans VM)
    filteredClusters.forEach(clu => {
      clu.nodes.forEach(n => {
        const key = `${clu.connId}:${n.node}`
        if (!hostsMap.has(key)) {
          hostsMap.set(key, { node: n.node, connName: clu.name, status: n.status || 'online', cpu: n.cpu, mem: n.mem, maxmem: n.maxmem, vms: [] })
        }
      })
    })

    // Puis, associer les VMs filtrées aux nœuds
    displayVms.forEach(vm => {
      const key = `${vm.connId}:${vm.node}`

      if (!hostsMap.has(key)) {
        hostsMap.set(key, { node: vm.node, connName: vm.connName, status: 'online', vms: [] })
      }

      hostsMap.get(key)!.vms.push(vm)
    })

    return Array.from(hostsMap.entries())
      .map(([key, h]) => ({
        key,
        node: h.node,
        connName: h.connName,
        status: h.status,
        cpu: h.cpu,
        mem: h.mem,
        maxmem: h.maxmem,
        vms: h.vms
      }))
      .sort((a, b) => a.node.localeCompare(b.node))
  }, [displayVms, filteredClusters])

  // Pools déclarés côté Proxmox, tous clusters confondus. Un pool vide n'est
  // cité par aucune VM : sans cette liste il n'existe pour aucune vue (#978).
  const declaredPools = useMemo(() => {
    const names = new Set<string>()

    clusters.forEach(clu => clu.pools?.forEach(pool => names.add(pool)))

    return names
  }, [clusters])

  // Clusters déclarant chaque pool : la vue fusionne les pools homonymes,
  // l'édition et la suppression doivent savoir sur quel cluster agir.
  const poolOwners = useMemo(() => {
    const owners = new Map<string, PoolOwner[]>()

    clusters.forEach(clu => clu.pools?.forEach(pool => {
      if (!owners.has(pool)) owners.set(pool, [])
      owners.get(pool)!.push({ connId: clu.connId, connName: clu.name, comment: clu.poolComments?.[pool] })
    }))

    return owners
  }, [clusters])

  // What the members dialog offers, built only while it is open.
  const poolMemberSources = useMemo(() => {
    if (!poolMembersDialog) return null
    const guests: Array<{ connId: string; vmid: number; type: string; node: string; name: string | null; status: string | null; template: boolean; pool: string | null }> = []
    const nodeStatus = new Map<string, string>()

    clusters.forEach(clu => clu.nodes.forEach(n => {
      if (n.status) nodeStatus.set(`${clu.connId}:${n.node}`, n.status)
      n.vms.forEach(vm => guests.push({
        connId: clu.connId,
        vmid: Number(vm.vmid),
        type: vm.type,
        node: n.node,
        name: vm.name || null,
        status: vm.status || null,
        template: !!vm.template,
        pool: vm.pool || null,
      }))
    }))

    const storages = clusterStorages.flatMap(cs => [
      ...(cs.sharedStorages || []).map(st => ({ connId: cs.connId, storage: st.storage })),
      ...(cs.nodes || []).flatMap(n => n.storages.map(st => ({ connId: cs.connId, storage: st.storage }))),
    ])

    return { guests, storages, nodeStatus }
  }, [poolMembersDialog, clusters, clusterStorages])

  const openCreatePool = useCallback((parent?: string) => {
    setPoolDialog({
      mode: 'create',
      parent,
      // Un sous-pool naît sur le cluster de son parent.
      clusters: parent ? (poolOwners.get(parent) || []) : clusters.map(c => ({ connId: c.connId, connName: c.name })),
    })
  }, [clusters, poolOwners])

  // Le panneau de droite (vue Pools) ouvre les mêmes dialogues que le menu du pool.
  useEffect(() => {
    if (!onPoolActions) return
    onPoolActions({
      create: () => openCreatePool(),
      members: poolid => {
        const owners = poolOwners.get(poolid)

        if (owners?.length) setPoolMembersDialog({ poolid, owners })
      },
    })
  }, [onPoolActions, openCreatePool, poolOwners])

  useEffect(() => () => onPoolActions?.(null), [onPoolActions])

  // Liste des pools uniques avec leurs VMs (filtrées, sans templates)
  const poolsList = useMemo(() => {
    const poolsMap = new Map<string, typeof displayVms>()
    const q = search.trim().toLowerCase()

    // Les pools déclarés en premier, pour qu'un pool sans invité ait sa ligne.
    // Sous recherche, seul son nom peut le retenir : il n'a aucune VM à faire
    // correspondre à la requête.
    declaredPools.forEach(pool => {
      if (!q || pool.toLowerCase().includes(q)) poolsMap.set(pool, [])
    })

    displayVms.forEach(vm => {
      const poolName = vm.pool || `(${t('common.none')})`

      if (!poolsMap.has(poolName)) {
        poolsMap.set(poolName, [])
      }

      poolsMap.get(poolName)!.push(vm)
    })

    return Array.from(poolsMap.entries())
      .map(([pool, vms]) => ({ pool, vms }))
      .sort((a, b) => {
        // "(None)" at the end
        if (a.pool === `(${t('common.none')})`) return 1
        if (b.pool === `(${t('common.none')})`) return -1

return a.pool.localeCompare(b.pool)
      })
  }, [displayVms, declaredPools, search, t])

  // Arbre hiérarchique des pools : PVE 8.1+ imbrique les pools via '/' dans leur ID.
  // Les pools intermédiaires sans VM directe sont synthétisés depuis les segments du chemin.
  type PoolTreeVm = (typeof displayVms)[number]
  type PoolTreeNode = { name: string; path: string; vms: PoolTreeVm[]; children: PoolTreeNode[]; totalCount: number }

  const poolsTree = useMemo(() => {
    const noneLabel = `(${t('common.none')})`
    const roots: PoolTreeNode[] = []
    const byPath = new Map<string, PoolTreeNode>()

    const getOrCreate = (path: string): PoolTreeNode => {
      const existing = byPath.get(path)

      if (existing) return existing

      const sep = path.lastIndexOf('/')
      const node: PoolTreeNode = { name: sep === -1 ? path : path.slice(sep + 1), path, vms: [], children: [], totalCount: 0 }

      byPath.set(path, node)

      if (sep === -1) {
        roots.push(node)
      } else {
        getOrCreate(path.slice(0, sep)).children.push(node)
      }

      return node
    }

    poolsList.forEach(({ pool, vms }) => {
      // Parité avec la Pool View du GUI Proxmox : les VMs hors pool ne sont pas montrées
      if (pool === noneLabel) return

      getOrCreate(pool).vms = vms
    })

    // Tri des enfants + compteur cumulé (VMs directes + descendants)
    const finalize = (node: PoolTreeNode): number => {
      node.children.sort((a, b) => a.name.localeCompare(b.name))
      node.totalCount = node.vms.length + node.children.reduce((sum, child) => sum + finalize(child), 0)

      return node.totalCount
    }

    roots.forEach(finalize)
    roots.sort((a, b) => a.name.localeCompare(b.name))

    return { roots, allPaths: Array.from(byPath.keys()) }
  }, [poolsList, t])

  const poolSubtreeHasVm = (node: PoolTreeNode, vmId: string): boolean =>
    node.vms.some(vm => `${vm.connId}:${vm.node}:${vm.type}:${vm.vmid}` === vmId) ||
    node.children.some(child => poolSubtreeHasVm(child, vmId))

  // roadmap#197: Ctrl/Cmd+click picks guests for a power action, their tags or the drain planner.
  const powerRights = useGuestPowerRights()
  const canTagGuests = useCanTagGuests()
  const guestPick = useTreeGuestPick(allVms, hasPowerRight(powerRights) || canTagGuests || hasPermission('vm.migrate'), selected?.type === 'vm' ? selected.id : null, hasPowerRight(powerRights))
  const pickNodes = useMemo(
    () => clusters.flatMap(c => c.nodes.map(n => ({ connId: c.connId, connName: c.name, node: n.node, status: n.status }))),
    [clusters],
  )
  const pickSelection = usePickedGuestSelection({ vms: guestPick.pickedVms, nodes: pickNodes, menuAt: guestPick.menuAt, closeMenu: guestPick.closeMenu, clear: guestPick.clear })

  // Props communes aux six sites de rendu de VmItem (modes vms, favoris, hôtes, pools, tags, templates)
  type VmRowSource = {
    connId: string
    connName: string
    node: string
    type: string
    vmid: string
    name: string
    status?: string
    cpu?: number
    mem?: number
    maxmem?: number
    template?: boolean
    isCluster?: boolean
    tags?: unknown
    lock?: string
    sshEnabled?: boolean
  }

  const buildVmItemProps = (vm: VmRowSource) => {
    const vmKey = `${vm.connId}:${vm.node}:${vm.type}:${vm.vmid}`

    return {
      vmKey,
      connId: vm.connId,
      connName: vm.connName,
      node: vm.node,
      vmType: vm.type,
      vmid: vm.vmid,
      name: vm.name,
      status: vm.status,
      cpu: vm.cpu,
      mem: vm.mem,
      maxmem: vm.maxmem,
      template: vm.template,
      isCluster: vm.isCluster,
      isSelected: selected?.id === vmKey,
      isMigrating: isVmMigrating(vm.connId, vm.vmid),
      isPendingAction: isVmPendingAction(vm.connId, vm.vmid),
      isFavorite: favorites.has(vmKey),
      onFavoriteToggle: () => toggleFavorite(vm.connId, vm.node, vm.type, vm.vmid, vm.name),
      onClick: () => onSelect({ type: 'vm', id: vmKey }),
      onDoubleClick: () => openConsoleWindow(vm.connId, vm.node, vm.type, vm.vmid),
      onContextMenu: (e: React.MouseEvent) => handleContextMenu(e, vm.connId, vm.node, vm.type, vm.vmid, vm.name, vm.status, vm.isCluster, vm.template, vm.sshEnabled),
      t,
      tags: vm.tags ? String(vm.tags).split(';').filter(Boolean) : undefined,
      showVmId,
      lock: vm.lock,
    }
  }

  // Rendu récursif d'un pool : header, VMs directes, puis sous-pools indentés
  const renderPoolNode = (node: PoolTreeNode, depth: number) => {
    const isCollapsed = collapsedSections.has(`pool:${node.path}`)

    return (
      <Box key={node.path}>
        {/* Header pool */}
        <Box
          className="pool-header"
          onContextMenu={e => {
            if (!canManagePools || !poolOwners.has(node.path)) return
            e.preventDefault()
            setPoolMenu({ mouseX: e.clientX, mouseY: e.clientY, path: node.path, count: node.totalCount })
          }}
          onClick={() => {
            const willCollapse = !isCollapsed

            toggleSection(`pool:${node.path}`)

            if (willCollapse && selected?.type === 'vm' && poolSubtreeHasVm(node, selected.id)) {
              onSelect(null)
            }
          }}
          sx={{
            display: 'flex',
            alignItems: 'center',
            gap: 1,
            px: 1.5,
            pl: 1.5 + depth * 2.5,
            py: 0.75,
            bgcolor: 'background.paper',
            borderBottom: '1px solid',
            borderColor: 'divider',
            cursor: 'pointer',
            '&:hover': { bgcolor: 'action.hover' }
          }}>
          <i className={isCollapsed ? "ri-add-line" : "ri-subtract-line"} style={{ fontSize: 14, opacity: 0.7 }} />
          <i className="ri-folder-fill" style={{ fontSize: 14, opacity: 0.7 }} />
          <Typography variant="body2" sx={{ fontWeight: 700, fontSize: 13 }}>{node.name}</Typography>
          <Typography variant="body2" sx={{ fontSize: 13, opacity: 0.5 }}>({node.totalCount})</Typography>
          <Typography variant="body2" noWrap sx={{ flex: 1, minWidth: 0, fontSize: 13, color: 'text.secondary' }}>
            {poolOwners.get(node.path)?.find(o => o.comment)?.comment || ''}
          </Typography>
          {canManagePools && poolOwners.has(node.path) && (
            <IconButton
              size="small"
              className="pool-actions"
              aria-label={t('common.actions')}
              onClick={e => {
                e.stopPropagation()
                setPoolMenu({ anchor: e.currentTarget, path: node.path, count: node.totalCount })
              }}
              sx={{ p: 0.25, opacity: 0.6, '.pool-header:hover &, &:focus-visible': { opacity: 1 } }}
            >
              <i className="ri-more-2-fill" style={{ fontSize: 16 }} />
            </IconButton>
          )}
        </Box>
        {/* VMs directes du pool */}
        {!isCollapsed && node.vms.map(vm => (
          <VmItem key={`${vm.connId}:${vm.node}:${vm.type}:${vm.vmid}`} variant="grouped" indent={depth} {...buildVmItemProps(vm)} />
        ))}
        {/* Sous-pools */}
        {!isCollapsed && node.children.map(child => renderPoolNode(child, depth + 1))}
      </Box>
    )
  }

  // Liste des tags uniques avec leurs VMs + entities (clusters/nodes)
  const tagsList = useMemo(() => {
    const tagsMap = new Map<string, { vms: typeof displayVms; entities: { type: 'cluster' | 'node'; connId: string; name: string; node?: string }[] }>()

    const getOrCreate = (tag: string) => {
      if (!tagsMap.has(tag)) tagsMap.set(tag, { vms: [], entities: [] })
      return tagsMap.get(tag)!
    }

    displayVms.forEach(vm => {
      if (vm.tags) {
        const vmTags = vm.tags.split(/[;,]/).map(t => t.trim()).filter(Boolean)
        vmTags.forEach(tag => getOrCreate(tag).vms.push(vm))
      } else {
        getOrCreate(`(${t('common.none')})`).vms.push(vm)
      }
    })

    // Merge ProxCenter entity tags (clusters/nodes)
    for (const [, entity] of entityTagsMap) {
      for (const tag of entity.tags) {
        getOrCreate(tag).entities.push({ type: entity.type, connId: entity.connId, name: entity.name, node: entity.node })
      }
    }

    return Array.from(tagsMap.entries())
      .map(([tag, data]) => ({ tag, vms: data.vms, entities: data.entities }))
      .sort((a, b) => {
        if (a.tag === `(${t('common.none')})`) return 1
        if (b.tag === `(${t('common.none')})`) return -1
        return a.tag.localeCompare(b.tag)
      })
  }, [displayVms, entityTagsMap])

  // Compter les templates
  const templatesCount = useMemo(() => {
    return filteredVms.filter(vm => vm.template).length
  }, [filteredVms])

  // Liste des favoris (VMs qui sont dans les favoris)
  const favoritesList = useMemo(() => {
    return filteredVms.filter(vm => {
      const vmKey = `${vm.connId}:${vm.node}:${vm.type}:${vm.vmid}`

      
return favorites.has(vmKey)
    })
  }, [filteredVms, favorites])

  // Network section: on-demand fetch of VLAN/bridge data
  type NetIface = { id: string; model: string; bridge: string; macaddr?: string; tag?: number; firewall?: boolean; rate?: number }
  type VmNetData = { vmid: string; name: string; node: string; type: string; status: string; connId?: string; nets: NetIface[] }
  const [networkData, setNetworkData] = useState<VmNetData[]>([])
  const [networkBridges, setNetworkBridges] = useState<HostBridgeItem[]>([])
  const [networkVlans, setNetworkVlans] = useState<HostVlanItem[]>([])
  const [networkSdnVnets, setNetworkSdnVnets] = useState<SdnVnetItem[]>([])
  const [networkVnetAliases, setNetworkVnetAliases] = useState<Record<string, Record<string, string>>>({})
  const [networkLoading, setNetworkLoading] = useState(false)
  const [networkFailedConnIds, setNetworkFailedConnIds] = useState<string[]>([])
  const networkFetchedRef = useRef(false)
  // Connection set of the latest Network fetch (see networkConnKey).
  const networkFetchedKeyRef = useRef<string | null>(null)

  // Tenant VNet view — replaces the conn/node/VLAN/VM walk for non-provider
  // tenants in the Network tree. Each entry mirrors what VnetsSection
  // already fetches via /api/v1/vdcs/{id}/vnets.
  type TenantVnetItem = {
    vdcId: string
    vdcName: string
    displayName: string
    pveName: string
    description?: string | null
    firewall?: boolean
    subnet?: { cidr: string; gateway: string; dnsServers: string[] } | null
  }
  const [tenantVnets, setTenantVnets] = useState<TenantVnetItem[]>([])
  const [tenantVnetsLoading, setTenantVnetsLoading] = useState(false)
  const tenantVnetsFetchedRef = useRef(false)
  // Task 14 — context filter: a precise vDC context narrows the tenant VNet
  // view to just that vDC's tvnets, same as the server already does for
  // the guest list. Union view (no active context) keeps every tvnet.
  const visibleTenantVnets = useMemo(
    () => (ctxIsActiveVdc ? tenantVnets.filter((v) => v.vdcId === ctxCookie) : tenantVnets),
    [tenantVnets, ctxIsActiveVdc, ctxCookie]
  )
  // Union view, ≥2 active vDCs (`showVdcNodes`): group the visible tvnets
  // under a collapsible vDC node per vDC, including an empty group for a
  // vDC that owns no VNet yet — a tenant should see every vDC they hold,
  // not just the ones already populated. Gated off (flat list, exactly as
  // before) in a precise context or for a mono-vDC tenant.
  const tenantVnetGrouping = useMemo(() => {
    if (!showVdcNodes) return null
    const byVdc = new Map<string, { vdcId: string; vdcName: string; vnets: TenantVnetItem[] }>()
    for (const v of myVdcs) {
      if (v.enabled !== false) byVdc.set(v.id, { vdcId: v.id, vdcName: v.name, vnets: [] })
    }
    const unmapped: TenantVnetItem[] = []
    for (const vnet of visibleTenantVnets) {
      const g = byVdc.get(vnet.vdcId)
      if (g) g.vnets.push(vnet)
      else unmapped.push(vnet) // defensive: vDC no longer in myVdcs (stale fetch/race)
    }
    for (const g of byVdc.values()) g.vnets.sort((a, b) => a.displayName.localeCompare(b.displayName))
    const groups = [...byVdc.values()].sort((a, b) => a.vdcName.localeCompare(b.vdcName))
    return { groups, unmapped }
  }, [showVdcNodes, myVdcs, visibleTenantVnets])
  // Shared leaf renderer for a single tenant VNet — used by both the flat
  // list (mono-vDC / precise context) and the per-vDC grouped tree below.
  const renderTvnetLeaf = useCallback((v: TenantVnetItem) => (
    <TreeItem
      key={`tvnet:${v.vdcId}:${v.displayName}`}
      itemId={`tvnet:${v.vdcId}:${v.displayName}`}
      label={
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, py: 0.25 }}>
          <i className="ri-git-branch-line" style={{ fontSize: 14, opacity: 0.55 }} />
          <Typography variant="body2" sx={{ fontSize: 13, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {v.displayName}
          </Typography>
          {v.subnet && (
            <span style={{ opacity: 0.45, fontSize: 11 }}>{v.subnet.cidr}</span>
          )}
        </Box>
      }
    />
  ), [])
  // Per-vDC attribution for the BACKUP tree (Task 14) — the union payload
  // (`pbsServers`) carries no vDC identity, unlike the Network tree's
  // tvnets. Context narrowing already happens server-side (a precise vDC
  // context returns only its own PBS namespaces), so this only matters for
  // the union view: a client-side join of each vDC's `pbsBindings`
  // (pbsConnectionId + datastore) against the payload's PBS servers /
  // datastores. Gated on the shared `showVdcNodes` — below 2 active vDCs,
  // in a precise context, or for provider/MSP, grouping stays off and the
  // tree renders exactly as before.
  type PbsVdcEntry = { pbs: TreePbsServer; datastore: TreePbsDatastore }
  const pbsVdcGrouping = useMemo(() => {
    if (!showVdcNodes) return null
    // (pbsConnectionId, datastore) -> vDCs bound to it. A datastore can be
    // bound by more than one vDC (shared PBS target) — it will appear
    // under every one of them below.
    const boundVdcsByKey = new Map<string, Array<{ id: string; name: string }>>()
    for (const v of myVdcs) {
      if (v.enabled === false) continue
      for (const b of v.pbsBindings ?? []) {
        const key = `${b.pbsConnectionId}::${b.datastore}`
        const list = boundVdcsByKey.get(key)
        if (list) list.push({ id: v.id, name: v.name })
        else boundVdcsByKey.set(key, [{ id: v.id, name: v.name }])
      }
    }
    const groups = new Map<string, { vdcId: string; vdcName: string; entries: PbsVdcEntry[] }>()
    for (const v of myVdcs) {
      if (v.enabled !== false) groups.set(v.id, { vdcId: v.id, vdcName: v.name, entries: [] })
    }
    const unmapped: PbsVdcEntry[] = []
    for (const pbs of pbsServers) {
      for (const datastore of pbs.datastores) {
        const boundVdcs = boundVdcsByKey.get(`${pbs.connId}::${datastore.name}`)
        if (!boundVdcs || boundVdcs.length === 0) {
          unmapped.push({ pbs, datastore }) // defensive: not bound to any vDC
          continue
        }
        for (const bv of boundVdcs) {
          const g = groups.get(bv.id)
          if (g) g.entries.push({ pbs, datastore })
          else unmapped.push({ pbs, datastore }) // defensive: binding's vDC no longer in myVdcs
        }
      }
    }
    const sortedGroups = [...groups.values()].sort((a, b) => a.vdcName.localeCompare(b.vdcName))
    return { groups: sortedGroups, unmapped }
  }, [showVdcNodes, myVdcs, pbsServers])

  // Task 16 (round 2) — same "absence = expanded" union as the Network tree
  // (see `effectiveNetworkExpanded` above), for `pbsvdcgrp:<vdcId>` groups.
  const effectiveBackupExpanded = useMemo(() => {
    if (!pbsVdcGrouping) return backupExpandedItems
    const groupIds = pbsVdcGrouping.groups
      .map(g => `pbsvdcgrp:${g.vdcId}`)
      .filter(id => !collapsedBackupVdcs.has(id.slice('pbsvdcgrp:'.length)))
    return [...new Set([...backupExpandedItems, ...groupIds])]
  }, [backupExpandedItems, pbsVdcGrouping, collapsedBackupVdcs])

  const handleBackupExpandedChange = useCallback((_event: React.SyntheticEvent | null, itemIds: string[]) => {
    if (!isHydrated) return
    const prevEffective = new Set(effectiveBackupExpanded)
    const nextSet = new Set(itemIds)
    const newlyCollapsed = [...prevEffective].filter(id => id.startsWith('pbsvdcgrp:') && !nextSet.has(id))
    const newlyExpanded = [...nextSet].filter(id => id.startsWith('pbsvdcgrp:') && !prevEffective.has(id))
    if (newlyCollapsed.length || newlyExpanded.length) {
      setCollapsedBackupVdcs(prev => {
        const next = new Set(prev)
        for (const id of newlyCollapsed) next.add(id.slice('pbsvdcgrp:'.length))
        for (const id of newlyExpanded) next.delete(id.slice('pbsvdcgrp:'.length))
        return next
      })
    }
    setBackupExpandedItems(itemIds.filter(id => !id.startsWith('pbsvdcgrp:')))
    expandingRef.current = true
    requestAnimationFrame(() => { expandingRef.current = false })
  }, [isHydrated, effectiveBackupExpanded])
  // Shared PBS server / datastore label renderers — used by the plain flat
  // tree (unchanged rendering) and, when grouping (Task 14), both by the
  // per-vDC groups and the ungrouped tail, so the visual result stays
  // identical in every branch.
  const renderPbsLabel = useCallback((pbs: TreePbsServer) => (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
      <Box component="span" sx={{ position: 'relative', display: 'inline-flex', width: 16, height: 16, flexShrink: 0, alignItems: 'center', justifyContent: 'center' }}>
        <i className='ri-hard-drive-2-fill' style={{ opacity: 0.8, fontSize: 16 }} />
        <Box sx={{ position: 'absolute', bottom: -2, right: -2, width: 8, height: 8, borderRadius: '50%', bgcolor: pbs.status === 'online' ? '#4caf50' : '#f44336', border: '1.5px solid', borderColor: 'background.paper' }} />
      </Box>
      <span style={{ fontSize: 13 }}>{pbs.name}</span>
      <span style={{ opacity: 0.5, fontSize: 11 }}>
        ({pbs.stats.backupCount} backups)
      </span>
    </Box>
  ), [])
  const renderDatastoreLabel = useCallback((ds: TreePbsDatastore) => (
    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
      <i className='ri-database-2-line' style={{ opacity: 0.6, fontSize: 14 }} />
      <span style={{ fontSize: 13 }}>{ds.name}</span>
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          gap: 0.5,
          ml: 'auto',
          opacity: 0.6
        }}
      >
        <Box
          sx={{
            width: 40,
            height: 4,
            bgcolor: 'divider',
            borderRadius: 1,
            overflow: 'hidden'
          }}
        >
          <Box
            sx={{
              width: `${ds.usagePercent}%`,
              height: '100%',
              bgcolor: ds.usagePercent > 90 ? 'error.main' : ds.usagePercent > 70 ? 'warning.main' : 'success.main',
            }}
          />
        </Box>
        <span style={{ fontSize: 10 }}>{ds.usagePercent}%</span>
      </Box>
      <span style={{ opacity: 0.5, fontSize: 11 }}>
        ({ds.backupCount})
      </span>
    </Box>
  ), [])
  // Network sub-items: inverted logic — collapsed by default, expanded when added to this set
  const [expandedNetSections, setExpandedNetSections] = useState<Set<string>>(new Set())
  // Network tree expanded items (not persisted — data is lazy-loaded)
  const [networkTreeExpandedItems, setNetworkTreeExpandedItems] = useState<string[]>([])

  // Task 16 (round 2) — "absence = expanded" for the vDC group level: union
  // the user's manually-expanded regular nodes with every current
  // `tvnetgrp:<vdcId>` that isn't in `collapsedNetworkVdcs`. `tenantVnetGrouping`
  // is `null` outside the aggregated ≥2-vDC view, so this degrades to
  // `networkTreeExpandedItems` unchanged everywhere else (provider tree,
  // mono-vDC, precise context) — immune to `myVdcs` (SWR) reference churn
  // since the collapse set, not a re-fired seed effect, is the source of
  // truth for "did the user collapse this group."
  const effectiveNetworkExpanded = useMemo(() => {
    if (!tenantVnetGrouping) return networkTreeExpandedItems
    const groupIds = tenantVnetGrouping.groups
      .map(g => `tvnetgrp:${g.vdcId}`)
      .filter(id => !collapsedNetworkVdcs.has(id.slice('tvnetgrp:'.length)))
    return [...new Set([...networkTreeExpandedItems, ...groupIds])]
  }, [networkTreeExpandedItems, tenantVnetGrouping, collapsedNetworkVdcs])

  // Routes a user's expand/collapse toggle to the right store: a
  // `tvnetgrp:` id goes to `collapsedNetworkVdcs` (the vDC-group source of
  // truth), everything else to `networkTreeExpandedItems` as before. Shared
  // by both the tenant (tvnetgrp-aware) and provider network SimpleTreeViews
  // — for the provider tree no itemId ever starts with `tvnetgrp:`, so the
  // extra filtering is a no-op there.
  const handleNetworkExpandedChange = useCallback((_event: React.SyntheticEvent | null, itemIds: string[]) => {
    if (!isHydrated) return
    const prevEffective = new Set(effectiveNetworkExpanded)
    const nextSet = new Set(itemIds)
    const newlyCollapsed = [...prevEffective].filter(id => id.startsWith('tvnetgrp:') && !nextSet.has(id))
    const newlyExpanded = [...nextSet].filter(id => id.startsWith('tvnetgrp:') && !prevEffective.has(id))
    if (newlyCollapsed.length || newlyExpanded.length) {
      setCollapsedNetworkVdcs(prev => {
        const next = new Set(prev)
        for (const id of newlyCollapsed) next.add(id.slice('tvnetgrp:'.length))
        for (const id of newlyExpanded) next.delete(id.slice('tvnetgrp:'.length))
        return next
      })
    }
    setNetworkTreeExpandedItems(itemIds.filter(id => !id.startsWith('tvnetgrp:')))
    expandingRef.current = true
    requestAnimationFrame(() => { expandingRef.current = false })
  }, [isHydrated, effectiveNetworkExpanded])

  const toggleNetSection = useCallback((key: string) => {
    setExpandedNetSections(prev => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }, [])
  const networkCacheRef = useRef<{ connIds: string; data: VmNetData[]; bridges: HostBridgeItem[]; vlans: HostVlanItem[]; sdnVnets: SdnVnetItem[]; vnetAliasesByConn: Record<string, Record<string, string>> } | null>(null)

  // Fetch the tenant's VNets (display + subnet info) — only meaningful for
  // non-provider tenants. Provider keeps the legacy bridge/VLAN walk.
  const fetchTenantVnets = useCallback(async () => {
    setTenantVnetsLoading(true)
    try {
      const vdcsRes = await fetch('/api/v1/vdcs')
      const vdcsJson = await vdcsRes.json()
      const allVdcs: Array<{ id: string; name: string; connectionId?: string }> = Array.isArray(vdcsJson?.data) ? vdcsJson.data : []
      const out: TenantVnetItem[] = []
      await Promise.all(allVdcs.map(async (v) => {
        try {
          const r = await fetch(`/api/v1/vdcs/${encodeURIComponent(v.id)}/vnets`)
          if (!r.ok) return
          const j = await r.json()
          const list: any[] = Array.isArray(j?.data) ? j.data : []
          for (const vnet of list) {
            out.push({
              vdcId: v.id,
              vdcName: v.name,
              displayName: vnet.displayName ?? vnet.pveName,
              pveName: vnet.pveName,
              description: vnet.description ?? null,
              firewall: !!vnet.firewall,
              subnet: vnet.subnet ?? null,
            })
          }
        } catch { /* skip vDC on transient error */ }
      }))
      out.sort((a, b) => a.vdcName.localeCompare(b.vdcName) || a.displayName.localeCompare(b.displayName))
      setTenantVnets(out)
    } finally {
      setTenantVnetsLoading(false)
    }
  }, [])

  // A vnet created/edited/deleted in VnetsSection (NetworkDashboard panel)
  // must refresh the tree's one-shot tvnet fetch: without this the NETWORK
  // branch keeps the pre-mutation list until a full page reload.
  useEffect(() => {
    const onChanged = () => { if (tenantVnetsFetchedRef.current) void fetchTenantVnets() }
    window.addEventListener('proxcenter:tenant-vnets-changed', onChanged)
    return () => window.removeEventListener('proxcenter:tenant-vnets-changed', onChanged)
  }, [fetchTenantVnets])

  // Fetch networks when section is expanded
  const fetchNetworks = useCallback(() => {
    const connIds = clusters.map(c => c.connId).filter(Boolean)
    if (connIds.length === 0) return
    const cacheKey = networkConnKey(clusters)
    networkFetchedKeyRef.current = cacheKey
    if (networkCacheRef.current?.connIds === cacheKey) {
      setNetworkData(networkCacheRef.current.data)
      setNetworkBridges(networkCacheRef.current.bridges)
      setNetworkVlans(networkCacheRef.current.vlans)
      setNetworkSdnVnets(networkCacheRef.current.sdnVnets)
      setNetworkVnetAliases(networkCacheRef.current.vnetAliasesByConn)
      return
    }
    setNetworkLoading(true)
    void fetchConnectionsNetworks(connIds, { retries: 2 }).then(({ data, bridges, vlans, sdnVnets, vnetAliasesByConn, failedConnIds }) => {
      // A newer fetch started once more clusters streamed in: drop this one so
      // a partial answer never replaces the full one.
      if (networkFetchedKeyRef.current !== cacheKey) return
      setNetworkData(data)
      setNetworkBridges(bridges)
      setNetworkVlans(vlans)
      setNetworkSdnVnets(sdnVnets)
      setNetworkVnetAliases(vnetAliasesByConn)
      setNetworkLoading(false)
      setNetworkFailedConnIds(failedConnIds)
      // Only cache when all connections succeeded so re-opening retries any partial failure
      if (failedConnIds.length === 0) {
        networkCacheRef.current = { connIds: cacheKey, data, bridges, vlans, sdnVnets, vnetAliasesByConn }
      } else {
        // Allow the next expand to re-fetch
        networkFetchedRef.current = false
      }
    })
  }, [clusters])
  const fetchNetworksRef = useRef(fetchNetworks)
  fetchNetworksRef.current = fetchNetworks

  // Persist Network section + inner tree (symmetry with the other sub-trees so
  // "Expand all" survives navigation end-to-end). Placed here, after the
  // `expandedNetSections` / `networkTreeExpandedItems` useState declarations
  // above, to avoid a TDZ on the dependency arrays.
  useEffect(() => {
    if (isHydrated) localStorage.setItem(`inventoryExpandedNetSections::${tenantScope}`, JSON.stringify([...expandedNetSections]))
  }, [expandedNetSections, isHydrated, tenantScope])
  useEffect(() => {
    if (isHydrated) localStorage.setItem(`inventoryNetworkTreeExpandedItems::${tenantScope}`, JSON.stringify(networkTreeExpandedItems))
  }, [networkTreeExpandedItems, isHydrated, tenantScope])

  // After hydration, if the Network section was persisted as open, the data
  // fetch has to be re-triggered manually — Network is lazy-loaded and the
  // click handler that normally fires the fetch never ran. We wait for SSE
  // to deliver `clusters` first so `fetchNetworks` has the connection list.
  useEffect(() => {
    if (!isHydrated) return
    if (!expandedNetSections.has('network')) return
    if (clusters.length === 0) return
    if (isFullClusterView) {
      if (!networkFetchedRef.current) {
        networkFetchedRef.current = true
        fetchNetworksRef.current?.()
      }
    } else {
      if (!tenantVnetsFetchedRef.current) {
        tenantVnetsFetchedRef.current = true
        void fetchTenantVnets()
      }
    }
  }, [isHydrated, expandedNetSections, clusters.length, isFullClusterView, fetchTenantVnets])

  // Clusters stream in one by one on first load: a Network fetch started with
  // the first cluster must be redone once the others arrive, otherwise only
  // whichever cluster answered first is listed.
  useEffect(() => {
    if (!isFullClusterView || !expandedNetSections.has('network')) return
    if (!networkFetchedRef.current || networkFetchedKeyRef.current === null) return
    const key = networkConnKey(clusters)
    if (key && key !== networkFetchedKeyRef.current) fetchNetworksRef.current?.()
  }, [clusters, expandedNetSections, isFullClusterView])

  // Build network tree: Connection → Node → [bridges] + VLAN buckets. VLAN
  // buckets are seeded from both guest NIC tags and host VLAN sub-interfaces so
  // VLANs with no attached VM still appear, mirroring empty bridges (issue #542).
  const networkTree = useMemo(() => {
    if (!networkData.length && !networkBridges.length && !networkVlans.length && !networkSdnVnets.length) return []

    type BucketEntry = { vm: VmNetData; netId: string; bridge: string }
    type Bucket = { tag: number | 'untagged'; entries: BucketEntry[] }

    // Group VMs by connId → node → vlan tag (no bridges in buckets)
    const vmConnMap = new Map<string, Map<string, Map<number | 'untagged', Bucket>>>()

    const ensureVmBucket = (cid: string, node: string, tag: number | 'untagged'): Bucket => {
      if (!vmConnMap.has(cid)) vmConnMap.set(cid, new Map())
      const nodeMap = vmConnMap.get(cid)!
      if (!nodeMap.has(node)) nodeMap.set(node, new Map())
      const vlanMap = nodeMap.get(node)!
      if (!vlanMap.has(tag)) vlanMap.set(tag, { tag, entries: [] })
      return vlanMap.get(tag)!
    }

    type VnetBucket = { vnet: SdnVnet; entries: BucketEntry[] }
    // connId -> node -> vnetId -> bucket
    const vnetConnMap = new Map<string, Map<string, Map<string, VnetBucket>>>()
    // connId -> vnetId -> SdnVnet  (per-connection: a plain bridge on conn B must
    // not match a vnet id from conn A)
    const sdnByConnVnet = new Map<string, Map<string, SdnVnet>>()
    for (const v of networkSdnVnets) {
      const cid = v.connId || 'unknown'
      if (!sdnByConnVnet.has(cid)) sdnByConnVnet.set(cid, new Map())
      sdnByConnVnet.get(cid)!.set(v.vnet, v)
    }
    const ensureVnetBucket = (cid: string, node: string, vnet: SdnVnet): VnetBucket => {
      if (!vnetConnMap.has(cid)) vnetConnMap.set(cid, new Map())
      const nodeMap = vnetConnMap.get(cid)!
      if (!nodeMap.has(node)) nodeMap.set(node, new Map())
      const byVnet = nodeMap.get(node)!
      if (!byVnet.has(vnet.vnet)) byVnet.set(vnet.vnet, { vnet, entries: [] })
      return byVnet.get(vnet.vnet)!
    }

    for (const vm of networkData) {
      const cid = vm.connId || 'unknown'
      const vnetsForConn = sdnByConnVnet.get(cid)
      for (const net of vm.nets) {
        const vnet = vnetsForConn?.get(net.bridge)
        if (vnet) {
          ensureVnetBucket(cid, vm.node, vnet).entries.push({ vm, netId: net.id, bridge: net.bridge })
        } else {
          const tag = net.tag ?? 'untagged'
          ensureVmBucket(cid, vm.node, tag).entries.push({ vm, netId: net.id, bridge: net.bridge })
        }
      }
    }

    // Seed a bucket for every host VLAN sub-interface so VLANs with no attached
    // VM still appear (issue #542). ensureVmBucket is a no-op when a VM already
    // created the bucket, so counts are never double-added.
    for (const v of networkVlans) {
      ensureVmBucket(v.connId || 'unknown', v.node, v.tag)
    }

    // Group host bridges by connId → node
    const bridgeNodeMap = new Map<string, Map<string, HostBridgeItem[]>>()
    for (const b of networkBridges) {
      const cid = b.connId || 'unknown'
      if (!bridgeNodeMap.has(cid)) bridgeNodeMap.set(cid, new Map())
      const nodeMap = bridgeNodeMap.get(cid)!
      if (!nodeMap.has(b.node)) nodeMap.set(b.node, [])
      nodeMap.get(b.node)!.push(b)
    }

    // Union of all connIds from VMs and bridges
    const allConnIds = new Set([...vmConnMap.keys(), ...bridgeNodeMap.keys(), ...vnetConnMap.keys()])

    return Array.from(allConnIds).map(connId => {
      const connName = clusters.find(c => c.connId === connId)?.name || connId
      // Union of nodes from VM map and bridge map
      const vmNodeMap = vmConnMap.get(connId) ?? new Map<string, Map<number | 'untagged', Bucket>>()
      const bridgesByNode = bridgeNodeMap.get(connId) ?? new Map<string, HostBridgeItem[]>()
      const vnetsByNode = vnetConnMap.get(connId) ?? new Map<string, Map<string, VnetBucket>>()
      const allNodes = new Set([...vmNodeMap.keys(), ...bridgesByNode.keys(), ...vnetsByNode.keys()])

      const nodes = Array.from(allNodes)
        .sort((a, b) => a.localeCompare(b))
        .map(node => {
          const vlanMap = vmNodeMap.get(node) ?? new Map<number | 'untagged', Bucket>()
          const nodeBridges = (bridgesByNode.get(node) ?? []).slice().sort((a, b) => a.iface.localeCompare(b.iface))
          const vlans = Array.from(vlanMap.values())
            .sort((a, b) => {
              if (a.tag === 'untagged') return 1
              if (b.tag === 'untagged') return -1
              return (a.tag as number) - (b.tag as number)
            })
            .map((bucket) => ({
              ...bucket,
              entries: bucket.entries.sort((a, b) => a.vm.name.localeCompare(b.vm.name)),
            }))
          const taggedVlans = vlans.filter(v => v.tag !== 'untagged').length
          const totalVms = vlans.reduce((sum, v) => sum + v.entries.length, 0)
          const vnets = Array.from((vnetsByNode.get(node) ?? new Map<string, VnetBucket>()).values())
            .map((b) => ({ ...b, entries: b.entries.slice().sort((a, z) => a.vm.name.localeCompare(z.vm.name)) }))
            .sort((a, b) => (a.vnet.alias || a.vnet.vnet).localeCompare(b.vnet.alias || b.vnet.vnet))
          const totalBridges = nodeBridges.length
          const totalVnets = vnets.length
          const vnetVms = vnets.reduce((sum, v) => sum + v.entries.length, 0)
          return { node, bridges: nodeBridges, vlans, vnets, totalVlans: taggedVlans, totalVms: totalVms + vnetVms, totalBridges, totalVnets }
        })
      return { connId, connName, nodes }
    }).sort((a, b) => a.connName.localeCompare(b.connName))
  }, [networkData, networkBridges, networkVlans, networkSdnVnets, clusters])

  // Expand all network tree items helper
  const expandNetworkOnLoadRef = useRef(false)
  const expandNetworkTreeItems = useCallback(() => {
    const items: string[] = []
    networkTree.forEach(({ connId, nodes }) => {
      items.push(`net-conn:${connId}`)
      nodes.forEach(({ node, vlans, vnets }) => {
        items.push(`net-node:${connId}:${node}`)
        vlans.forEach(({ tag }) => items.push(`net-vlan:${connId}:${node}:${tag}`))
        vnets.forEach(({ vnet }) => items.push(`net-vnet:${connId}:${node}:${vnet.vnet}`))
      })
    })
    setNetworkTreeExpandedItems(items)
  }, [networkTree])

  const expandNetworkTreeItemsRef = useRef(expandNetworkTreeItems)
  expandNetworkTreeItemsRef.current = expandNetworkTreeItems

  // Auto-expand network tree when data arrives after Expand All
  useEffect(() => {
    if (expandNetworkOnLoadRef.current && networkTree.length > 0) {
      expandNetworkOnLoadRef.current = false
      expandNetworkTreeItemsRef.current()
    }
  }, [networkTree])

  // Notifier le parent quand les hosts changent
  useEffect(() => {
    onHostsChange?.(hostsList.map(h => ({
      key: h.key,
      node: h.node,
      connId: h.vms[0]?.connId || h.key.split(':')[0],
      connName: h.connName,
      status: h.status,
      cpu: h.cpu,
      mem: h.mem,
      maxmem: h.maxmem,
      vms: h.vms.map(vm => ({
        ...vm,
        type: vm.type as 'qemu' | 'lxc',
        tags: vm.tags?.split(';').filter(Boolean)
      }))
    })))
  }, [hostsList, onHostsChange])

  // Notifier le parent quand les pools changent
  useEffect(() => {
    onPoolsChange?.(poolsList.map(p => ({
      pool: p.pool,
      comment: poolOwners.get(p.pool)?.find(o => o.comment)?.comment,
      vms: p.vms.map(vm => ({
        ...vm,
        type: vm.type as 'qemu' | 'lxc',
        tags: vm.tags?.split(';').filter(Boolean)
      }))
    })))
  }, [poolsList, poolOwners, onPoolsChange])

  // Notifier le parent quand les tags changent
  useEffect(() => {
    onTagsChange?.(tagsList.map(t => ({
      tag: t.tag,
      vms: t.vms.map(vm => ({
        ...vm,
        type: vm.type as 'qemu' | 'lxc',
        tags: vm.tags?.split(';').filter(Boolean)
      }))
    })))
  }, [tagsList, onTagsChange])

  // Notifier le parent quand les PBS servers changent
  useEffect(() => {
    onPbsServersChange?.(pbsServers)
  }, [pbsServers, onPbsServersChange])

  // Notifier le parent quand les storages changent
  useEffect(() => {
    onStoragesChange?.(clusterStorages)
  }, [clusterStorages, onStoragesChange])

  // Notifier le parent quand les hyperviseurs externes changent
  useEffect(() => {
    onExternalHypervisorsChange?.(externalHypervisors)
  }, [externalHypervisors, onExternalHypervisorsChange])

  useEffect(() => {
    onInventoryLoadedChange?.(inventoryLoaded)
  }, [inventoryLoaded, onInventoryLoadedChange])

  type VdcHeaderRow = { __vdcHeader: { vdcId: string; vdcName: string; count: number } }

  // Per-vDC guest grouping for the flat list tenants actually see (`vms`
  // mode — `tree` is unreachable to them, forced by useRBACScopeProfile; the
  // vDC root nodes that used to live in the tree arm were dead code for that
  // population). One collapsible header row per active vDC in `myVdcs`,
  // including vDCs with no cluster in inventory yet — they still render,
  // with "(0)" (the OVH / PVE-STORE-GRA4 case from the QA pass). Gated on
  // the shared `showVdcNodes` (aggregated view, ≥2 vDCs, no active precise
  // context) — below that, or if `useMyVdcs` failed/is still loading, this
  // is `null` and `flatItems` falls back to the plain flat list exactly as
  // before the vDC chantier, which is naturally fail-open.
  const vmsGroupedRows = useMemo(() => {
    if (!showVdcNodes) return null
    const groups = new Map<string, { vdcId: string; vdcName: string; vms: typeof displayVms }>()
    for (const v of myVdcs) {
      if (v.enabled !== false) groups.set(v.id, { vdcId: v.id, vdcName: v.name, vms: [] })
    }
    const unmapped: typeof displayVms = []
    for (const vm of displayVms) {
      const vdc = vdcByConnId.get(vm.connId)
      const g = vdc ? groups.get(vdc.id) : undefined
      if (g) g.vms.push(vm)
      else unmapped.push(vm) // defensive: stale/unmapped connId — still shown, ungrouped
    }
    const rows: (VdcHeaderRow | (typeof displayVms)[number])[] = []
    for (const g of [...groups.values()].sort((a, b) => a.vdcName.localeCompare(b.vdcName))) {
      rows.push({ __vdcHeader: { vdcId: g.vdcId, vdcName: g.vdcName, count: g.vms.length } })
      if (!collapsedVdcs.has(g.vdcId)) rows.push(...g.vms)
    }
    rows.push(...unmapped)
    return rows
  }, [showVdcNodes, myVdcs, vdcByConnId, displayVms, collapsedVdcs])

  const flatItems = useMemo(() => {
    if (viewMode === 'vms') return (vmsGroupedRows ?? displayVms) as typeof displayVms
    if (viewMode === 'favorites') return favoritesList
    if (viewMode === 'templates') return filteredVms.filter(vm => vm.template)
    return null
  }, [viewMode, vmsGroupedRows, displayVms, favoritesList, filteredVms])

  // Only the flat views are virtualized. Left enabled in the tree view, the
  // virtualizer still listens to the shared scroll container and re-renders
  // the whole tree on every scroll event (#1373).
  const virtualizer = useVirtualizer({
    count: flatItems?.length ?? 0,
    getScrollElement: () => virtualScrollRef.current,
    estimateSize: () => 30,
    overscan: 10,
    enabled: flatItems !== null,
  })

  const isTreeExpanded = manualExpandedItems.length > 1 || storageExpandedItems.length > 0 || backupExpandedItems.length > 0 || migrationExpandedItems.length > 0 || expandedNetSections.size > 0
  const isSectionsAllExpanded = collapsedSections.size === 0

  const header = useMemo(
    () => (
      <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, px: 1, pt: 1.5, pb: 0.5 }}>
        {/* Recherche + actions */}
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
          <TextField
            size='small'
            placeholder={t('common.search')}
            value={searchInput}
            onChange={e => setSearchInput(e.target.value)}
            sx={{
              flex: 1,
              '& .MuiOutlinedInput-root': {
                height: 32,
                fontSize: 13,
              },
              '& .MuiOutlinedInput-input': {
                py: 0.5,
              }
            }}
            slotProps={{ input: {
              startAdornment: (
                <InputAdornment position='start'>
                  <SearchIcon sx={{ fontSize: 18, opacity: 0.6 }} />
                </InputAdornment>
              ),
              endAdornment: searchInput ? (
                <InputAdornment position='end'>
                  <IconButton size='small' onClick={() => { setSearchInput(''); setSearch('') }} sx={{ p: 0.25 }}>
                    <ClearIcon sx={{ fontSize: 16 }} />
                  </IconButton>
                </InputAdornment>
              ) : null
            } }}
          />
          {onRefresh && (
            <Tooltip title={t('common.refresh')}>
              <span>
                <IconButton
                  aria-label={t('common.refresh')}
                  size='small'
                  onClick={onRefresh}
                  disabled={refreshLoading || refreshing}
                  aria-busy={refreshing}
                  sx={{ '@keyframes spin': { '0%': { transform: 'rotate(0deg)' }, '100%': { transform: 'rotate(360deg)' } }, ...(refreshing && { '& i': { animation: 'spin 1s linear infinite' } }) }}
                >
                  <RefreshIcon fontSize='small' />
                </IconButton>
              </span>
            </Tooltip>
          )}
          {viewMode === 'tree' && (
            <Tooltip title={isTreeExpanded ? t('inventory.collapseAll') : t('inventory.expandAll')}>
              <IconButton size='small' onClick={isTreeExpanded ? collapseAll : expandAll}>
                <i className={isTreeExpanded ? 'ri-contract-up-down-line' : 'ri-expand-up-down-line'} style={{ fontSize: 18 }} />
              </IconButton>
            </Tooltip>
          )}
          {(viewMode === 'hosts' || viewMode === 'pools' || viewMode === 'tags') && (
            <Tooltip title={isSectionsAllExpanded ? t('inventory.collapseAll') : t('inventory.expandAll')}>
              <IconButton size='small' onClick={() => {
                if (isSectionsAllExpanded) {
                  const keys = viewMode === 'hosts' ? hostsList.map(h => `host:${h.key}`)
                    : viewMode === 'pools' ? poolsTree.allPaths.map(p => `pool:${p}`)
                    : tagsList.map(t => `tag:${t.tag}`)
                  collapseAllSections(keys)
                } else {
                  expandAllSections()
                }
              }}>
                <i className={isSectionsAllExpanded ? 'ri-contract-up-down-line' : 'ri-expand-up-down-line'} style={{ fontSize: 18 }} />
              </IconButton>
            </Tooltip>
          )}
          {viewMode === 'pools' && canManagePools && clusters.length > 0 && (
            <Tooltip title={t('inventory.createPool')}>
              <IconButton size='small' onClick={() => openCreatePool()}>
                <i className="ri-folder-add-line" style={{ fontSize: 18 }} />
              </IconButton>
            </Tooltip>
          )}
          {onToggleShowVmId && (
            <Tooltip title={showVmId ? t('inventory.hideVmId') : t('inventory.showVmId')}>
              <IconButton size='small' onClick={onToggleShowVmId} sx={{ color: showVmId ? 'primary.main' : 'text.disabled' }}>
                <i className="ri-hashtag" style={{ fontSize: 16 }} />
              </IconButton>
            </Tooltip>
          )}
          {viewMode === 'tree' && onToggleGuestSort && (
            <Tooltip title={guestSort === 'name' ? t('inventory.sortGuestsByVmid') : t('inventory.sortGuestsByName')}>
              <IconButton size='small' onClick={onToggleGuestSort} sx={{ color: guestSort === 'name' ? 'primary.main' : 'text.disabled' }}>
                <i className={guestSort === 'name' ? 'ri-sort-alphabet-asc' : 'ri-sort-number-asc'} style={{ fontSize: 16 }} />
              </IconButton>
            </Tooltip>
          )}
          {onCollapse && (
            <Tooltip title={isCollapsed ? t('common.showMore') : t('common.showLess')}>
              <IconButton
                size='small'
                onClick={onCollapse}
                sx={{
                  bgcolor: 'action.hover',
                  '&:hover': { bgcolor: 'action.selected' }
                }}
              >
                <i
                  className={isCollapsed ? 'ri-side-bar-fill' : 'ri-side-bar-line'}
                  style={{ fontSize: 16 }}
                />
              </IconButton>
            </Tooltip>
          )}
        </Box>

        {/* Sélecteur de vue avec icônes */}
        <ToggleButtonGroup
          value={viewMode}
          exclusive
          onChange={(_, v) => {
            if (v) {
              setViewMode(v)

              if (v === 'tree') {
                onSelect({ type: 'root', id: 'root' })
              } else {
                onSelect(null)
              }
            }
          }}
          size="small"
          fullWidth
          sx={{
            '& .MuiToggleButton-root': {
              py: 0.5,
              px: 1,
              minWidth: 0,
              flex: 1
            }
          }}
        >
          {(!allowedViewModes || allowedViewModes.has('tree')) && (
            <ToggleButton value="tree">
              <Tooltip title={t('navigation.inventory')}>
                <i className="ri-node-tree" style={{ fontSize: 16 }} />
              </Tooltip>
            </ToggleButton>
          )}
          {(!allowedViewModes || allowedViewModes.has('vms')) && (
            <ToggleButton value="vms">
              <Tooltip title={`${t('inventory.guests')} (${displayVms.length})`}>
                <i className="ri-computer-line" style={{ fontSize: 16 }} />
              </Tooltip>
            </ToggleButton>
          )}
          {(!allowedViewModes || allowedViewModes.has('hosts')) && (
            <ToggleButton value="hosts">
              <Tooltip title={`${t('inventory.nodes')} (${hostsList.length})`}>
                <i className="ri-server-line" style={{ fontSize: 16 }} />
              </Tooltip>
            </ToggleButton>
          )}
          {(!allowedViewModes || allowedViewModes.has('pools')) && (
            <ToggleButton value="pools">
              <Tooltip title={`${t('storage.pools')} (${poolsTree.allPaths.length})`}>
                <i className="ri-folder-line" style={{ fontSize: 16 }} />
              </Tooltip>
            </ToggleButton>
          )}
          {(!allowedViewModes || allowedViewModes.has('tags')) && (
            <ToggleButton value="tags">
              <Tooltip title={`Tags (${tagsList.length})`}>
                <i className="ri-price-tag-3-line" style={{ fontSize: 16 }} />
              </Tooltip>
            </ToggleButton>
          )}
          {(!allowedViewModes || allowedViewModes.has('favorites')) && (
            <ToggleButton value="favorites">
              <Tooltip title={`${t('navigation.favorites')} (${favoritesList.length})`}>
                <i className={favoritesList.length > 0 ? "ri-star-fill" : "ri-star-line"} style={{ fontSize: 16, color: favoritesList.length > 0 ? '#ffc107' : undefined }} />
              </Tooltip>
            </ToggleButton>
          )}
          {(!allowedViewModes || allowedViewModes.has('templates')) && (
            <ToggleButton value="templates">
              <Tooltip title={`${t('navigation.templates')} (${templatesCount})`}>
                <i className="ri-file-copy-line" style={{ fontSize: 16 }} />
              </Tooltip>
            </ToggleButton>
          )}
        </ToggleButtonGroup>
      </Box>
    ),
    [loading, searchInput, viewMode, displayVms.length, hostsList.length, poolsTree, tagsList.length, templatesCount, favoritesList.length, onRefresh, refreshLoading, refreshing, onCollapse, isCollapsed, allowedViewModes, theme.palette.mode, expandAll, collapseAll, expandAllSections, collapseAllSections, isTreeExpanded, isSectionsAllExpanded, showVmId, onToggleShowVmId, guestSort, onToggleGuestSort, canManagePools, clusters.length, openCreatePool]
  )

  return (
    <Box sx={{ display: 'flex', flexDirection: 'column', gap: 1, flex: 1, minHeight: 0 }}>
      <Box sx={{ flexShrink: 0 }}>
        {header}
      </Box>
      <Box
        ref={virtualScrollRef}
        onClickCapture={guestPick.onClickCapture}
        onContextMenuCapture={guestPick.onContextMenuCapture}
        sx={{ flex: 1, minHeight: 0, overflow: 'auto', ...guestPick.rowsSx }}
      >
      <GuestSelectionBar selection={pickSelection} sticky compact onTagsWritten={onVmTagsChange} />

      {error ? <Alert severity='error'>{error}</Alert> : null}

      {loading ? (
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, p: 1 }}>
          <CircularProgress size={18} />
          <Typography variant='body2'>{t('common.loading')}</Typography>
        </Box>
      ) : null}

      {/* Mode VMs : liste à plat de toutes les VMs */}
      {viewMode === 'vms' ? (
        <Box sx={{ display: 'flex', flexDirection: 'column' }}>
          {/* PROXMOX VE section header — keeps visual parity with the
              STORAGES / BACKUP sections rendered below in the same mode.
              Gated on `clusters.length` so an empty vDC (zero VMs) still
              shows the header above the empty-state message instead of
              the message floating with no context. */}
          {clusters.length > 0 && (
            <Box
              onClick={() => onSelect({ type: 'root', id: 'root' })}
              sx={{
                display: 'flex', alignItems: 'center', gap: 1, px: 1.5, py: 0.75,
                bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)',
                borderTop: '1px solid', borderBottom: '1px solid', borderColor: 'divider',
                cursor: 'pointer',
                '&:hover': { bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.09)' : 'rgba(0,0,0,0.09)' },
              }}
            >
              <img
                src={theme.palette.mode === 'dark' ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'}
                alt=""
                style={{ width: 14, height: 14 }}
              />
              <Typography variant="body2" sx={{ fontWeight: 700 }}>
                {t('inventory.headerProxmoxVe')}
              </Typography>
              <Typography variant="caption" sx={{ opacity: 0.5 }}>
                ({displayVms.length} VM{displayVms.length > 1 ? 's' : ''})
              </Typography>
            </Box>
          )}
          {flatItems!.length === 0 ? (
            <Box sx={{ p: 2, textAlign: 'center' }}>
              <Typography variant='body2' sx={{ opacity: 0.6 }}>
                {search.trim() ? `${t('common.noResults')} "${search}"` : t('common.noResults')}
              </Typography>
            </Box>
          ) : (
            <Box sx={{ height: `${virtualizer.getTotalSize()}px`, width: '100%', position: 'relative' }}>
              {virtualizer.getVirtualItems().map(virtualRow => {
                const row = flatItems![virtualRow.index] as unknown as (VdcHeaderRow | (typeof displayVms)[number])

                if ('__vdcHeader' in row) {
                  const { vdcId, vdcName, count } = row.__vdcHeader
                  const isVdcCollapsed = collapsedVdcs.has(vdcId)
                  const isVdcEmpty = count === 0
                  return (
                    <Box
                      key={virtualRow.key}
                      ref={virtualizer.measureElement}
                      data-index={virtualRow.index}
                      sx={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        transform: `translateY(${virtualRow.start}px)`,
                      }}
                    >
                      {/* Per-vDC collapsible group node (Task 16) — +1 node level
                          above the guests, same collapse affordance/icon vocabulary
                          as the other section and host-row headers in this file
                          (ri-add-line closed / ri-subtract-line open). Toggling
                          omits/re-includes this vDC's VM rows from `flatItems`;
                          the virtualizer already remeasures on that change.
                          When `count === 0` (Task 19) there is nothing to expand:
                          no chevron, no click affordance — just a spacer to keep
                          the cloud icon/label aligned with non-empty vDC rows. */}
                      <Box
                        onClick={isVdcEmpty ? undefined : () => toggleVdcCollapsed(vdcId)}
                        sx={{
                          // Plain indented tree-node row — no filled banner, matching
                          // the tvnetgrp/pbsvdcgrp vDC nodes in NETWORK/BACKUP (native
                          // TreeItem rows have no background/border of their own).
                          // `pl: 0.75` sits shallower than the VM rows below it
                          // (`px: 1.5`), so the vDC node reads as +1 level ABOVE its
                          // guests — same parent/child relationship as a tvnetgrp
                          // TreeItem sitting above its (unindented-by-us, natively
                          // nested) tvnet leaves.
                          display: 'flex', alignItems: 'center', gap: 1, pl: 0.75, pr: 1.5, py: 0.5,
                          ...(isVdcEmpty ? {} : { cursor: 'pointer', '&:hover': { bgcolor: 'action.hover' } }),
                        }}
                      >
                        {isVdcEmpty ? (
                          <Box component="span" sx={{ width: 14, flexShrink: 0 }} />
                        ) : (
                          <Box component="i" className={isVdcCollapsed ? 'ri-add-line' : 'ri-subtract-line'} sx={{ fontSize: 14, opacity: 0.7 }} />
                        )}
                        <Box component="i" className="ri-cloud-line" sx={{ fontSize: 14, opacity: 0.7 }} />
                        {/* Match the tvnetgrp/pbsvdcgrp label exactly (full
                            text.primary, weight 700, size 13) — only the
                            count stays muted, same as the other sections. */}
                        <Typography variant="body2" sx={{ fontWeight: 700, fontSize: 13 }}>{vdcName}</Typography>
                        <span style={{ opacity: 0.5, fontSize: 11 }}>({count})</span>
                      </Box>
                    </Box>
                  )
                }

                const vm = row
                return (
                  <Box
                    key={virtualRow.key}
                    ref={virtualizer.measureElement}
                    data-index={virtualRow.index}
                    sx={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      transform: `translateY(${virtualRow.start}px)`,
                    }}
                  >
                    <VmItem
                      variant="flat"
                      showNode={showNodeCaption}
                      nodeStatus={nodeStatusByKey.get(`${vm.connId}:${vm.node}`)}
                      {...buildVmItemProps(vm)}
                    />
                  </Box>
                )
              })}
            </Box>
          )}
        </Box>
      ) : viewMode === 'favorites' ? (

        /* Mode Favoris */
        <Box sx={{ display: 'flex', flexDirection: 'column' }}>
          {favoritesList.length === 0 ? (
            <Box sx={{ p: 2, textAlign: 'center' }}>
              <i className="ri-star-line" style={{ fontSize: 32, opacity: 0.2 }} />
              <Typography variant='body2' sx={{ opacity: 0.6, mt: 1 }}>
                {t('common.noResults')}
              </Typography>
              <Typography variant='caption' sx={{ opacity: 0.4 }}>
                {t('common.add')}
              </Typography>
            </Box>
          ) : (
            <Box sx={{ height: `${virtualizer.getTotalSize()}px`, width: '100%', position: 'relative' }}>
              {virtualizer.getVirtualItems().map(virtualRow => {
                const vm = flatItems![virtualRow.index]
                return (
                  <Box
                    key={virtualRow.key}
                    ref={virtualizer.measureElement}
                    data-index={virtualRow.index}
                    sx={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      transform: `translateY(${virtualRow.start}px)`,
                    }}
                  >
                    <VmItem
                      variant="favorite"
                      showNode={showNodeCaption}
                      nodeStatus={nodeStatusByKey.get(`${vm.connId}:${vm.node}`)}
                      {...buildVmItemProps(vm)}
                      isFavorite
                    />
                  </Box>
                )
              })}
            </Box>
          )}
        </Box>
      ) : viewMode === 'hosts' ? (

        /* Mode Hôtes : groupé par hôte */
        <Box sx={{ display: 'flex', flexDirection: 'column' }}>
          {hostsList.length === 0 ? (
            <Box sx={{ p: 2, textAlign: 'center' }}>
              <Typography variant='body2' sx={{ opacity: 0.6 }}>{t('common.noResults')}</Typography>
            </Box>
          ) : (
            hostsList.map(host => {
              const isCollapsed = collapsedSections.has(`host:${host.key}`)

              
return (
              <Box key={host.key}>
                {/* Header hôte */}
                <Box
                  onClick={() => {
                    const willCollapse = !isCollapsed
                    toggleSection(`host:${host.key}`)
                    if (willCollapse && selected?.type === 'vm') {
                      const isInHost = host.vms.some(vm => `${vm.connId}:${vm.node}:${vm.type}:${vm.vmid}` === selected.id)
                      if (isInHost) onSelect(null)
                    }
                  }}
                  sx={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 1,
                    px: 1.5,
                    py: 0.75,
                    bgcolor: 'background.paper',
                    borderBottom: '1px solid',
                    borderColor: 'divider',
                    cursor: 'pointer',
                    '&:hover': { bgcolor: 'action.hover' }
                  }}>
                  <i className={isCollapsed ? "ri-add-line" : "ri-subtract-line"} style={{ fontSize: 14, opacity: 0.7 }} />
                  <NodeIcon status={host.status || 'online'} size={16} />
                  <Typography variant="body2" sx={{ fontWeight: 700, fontSize: 13 }}>{host.node}</Typography>
                  <Typography variant="body2" sx={{ fontSize: 13, opacity: 0.5 }}>({host.vms.length})</Typography>
                  <Typography variant="body2" sx={{ fontSize: 13, opacity: 0.4, ml: 'auto' }}>{host.connName}</Typography>
                </Box>
                {/* VMs de l'hôte */}
                {!isCollapsed && host.vms.map(vm => (
                  <VmItem key={`${vm.connId}:${vm.node}:${vm.type}:${vm.vmid}`} variant="grouped" {...buildVmItemProps(vm)} />
                ))}
              </Box>
            )})
          )}
        </Box>
      ) : viewMode === 'pools' ? (

        /* Mode Pools : hiérarchie de pools (imbrication PVE via '/') */
        <Box sx={{ display: 'flex', flexDirection: 'column' }}>
          {poolsTree.roots.length === 0 ? (
            <Box sx={{ p: 2, textAlign: 'center' }}>
              <Typography variant='body2' sx={{ opacity: 0.6 }}>{t('common.noResults')}</Typography>
            </Box>
          ) : (
            poolsTree.roots.map(node => renderPoolNode(node, 0))
          )}
        </Box>
      ) : viewMode === 'tags' ? (

        /* Mode Tags : groupé par tag */
        <Box sx={{ display: 'flex', flexDirection: 'column' }}>
          {tagsList.length === 0 ? (
            <Box sx={{ p: 2, textAlign: 'center' }}>
              <Typography variant='body2' sx={{ opacity: 0.6 }}>{t('common.noResults')}</Typography>
            </Box>
          ) : (
            tagsList.map(({ tag, vms, entities }) => {
              const isCollapsed = collapsedSections.has(`tag:${tag}`)
              const totalCount = vms.length + entities.length
              const tagConnId = vms[0]?.connId || entities[0]?.connId
              const tc = getTagColor(tag, tagConnId).bg


return (
              <Box key={tag}>
                {/* Header tag */}
                <Box
                  onClick={() => {
                    const willCollapse = !isCollapsed
                    toggleSection(`tag:${tag}`)
                    if (willCollapse && selected?.type === 'vm') {
                      const isInTag = vms.some(vm => `${vm.connId}:${vm.node}:${vm.type}:${vm.vmid}` === selected.id)
                      if (isInTag) onSelect(null)
                    }
                  }}
                  sx={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 1,
                    px: 1.5,
                    py: 0.75,
                    bgcolor: 'background.paper',
                    borderBottom: '1px solid',
                    borderColor: 'divider',
                    cursor: 'pointer',
                    '&:hover': { bgcolor: 'action.hover' }
                  }}>
                  <i className={isCollapsed ? "ri-add-line" : "ri-subtract-line"} style={{ fontSize: 14, opacity: 0.7 }} />
                  <i className="ri-price-tag-3-fill" style={{ fontSize: 14, color: tc }} />
                  <Typography variant="body2" sx={{ fontWeight: 700, fontSize: 13, color: tc }}>{tag}</Typography>
                  <Typography variant="body2" sx={{ fontSize: 13, opacity: 0.5 }}>({totalCount})</Typography>
                </Box>
                {/* Entities (clusters/nodes) avec ce tag */}
                {!isCollapsed && entities.map(entity => {
                  const entityKey = entity.type === 'cluster' ? `cluster:${entity.connId}` : `node:${entity.connId}:${entity.node}`
                  const isSelected = selected?.id === (entity.type === 'cluster' ? entity.connId : `${entity.connId}:${entity.node}`)
                  const clu = clusters.find(c => c.connId === entity.connId)
                  const nodeData = entity.type === 'node' ? clu?.nodes.find(n => n.node === entity.node) : null
                  return (
                    <Box
                      key={`${entityKey}-${tag}`}
                      onClick={() => onSelect({ type: entity.type === 'cluster' ? 'cluster' : 'node', id: entity.type === 'cluster' ? entity.connId : `${entity.connId}:${entity.node}` })}
                      sx={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 1,
                        px: 2.5,
                        py: 0.5,
                        cursor: 'pointer',
                        bgcolor: isSelected ? 'action.selected' : 'transparent',
                        '&:hover': { bgcolor: isSelected ? 'action.selected' : 'action.hover' },
                        borderBottom: '1px solid',
                        borderColor: 'divider',
                      }}
                    >
                      {entity.type === 'cluster' ? (
                        <ClusterIcon nodes={clu?.nodes || []} size={14} />
                      ) : (
                        <NodeIcon status={nodeData?.status} maintenance={nodeData?.maintenance} size={14} />
                      )}
                      <Typography variant="body2" sx={{ fontSize: 12.5, fontWeight: isSelected ? 600 : 400 }}>
                        {entity.name}
                      </Typography>
                      <Typography variant="caption" sx={{ opacity: 0.4, fontSize: 10, ml: 'auto' }}>
                        {entity.type === 'cluster' ? 'cluster' : 'node'}
                      </Typography>
                    </Box>
                  )
                })}
                {/* VMs avec ce tag */}
                {!isCollapsed && vms.map(vm => (
                  <VmItem key={`${vm.connId}:${vm.node}:${vm.type}:${vm.vmid}-${tag}`} variant="grouped" {...buildVmItemProps(vm)} />
                ))}
              </Box>
            )})
          )}
        </Box>
      ) : viewMode === 'templates' ? (

        /* Mode Templates : uniquement les templates */
        <Box sx={{ display: 'flex', flexDirection: 'column' }}>
          {filteredVms.filter(vm => vm.template).length === 0 ? (
            <Box sx={{ p: 2, textAlign: 'center' }}>
              <Typography variant='body2' sx={{ opacity: 0.6 }}>{t('common.noResults')}</Typography>
            </Box>
          ) : (
            <Box sx={{ height: `${virtualizer.getTotalSize()}px`, width: '100%', position: 'relative' }}>
              {virtualizer.getVirtualItems().map(virtualRow => {
                const vm = flatItems![virtualRow.index]
                return (
                  <Box
                    key={virtualRow.key}
                    ref={virtualizer.measureElement}
                    data-index={virtualRow.index}
                    sx={{
                      position: 'absolute',
                      top: 0,
                      left: 0,
                      width: '100%',
                      transform: `translateY(${virtualRow.start}px)`,
                    }}
                  >
                    <VmItem
                      variant="template"
                      showNode={showNodeCaption}
                      nodeStatus={nodeStatusByKey.get(`${vm.connId}:${vm.node}`)}
                      {...buildVmItemProps(vm)}
                      onDoubleClick={undefined}
                    />
                  </Box>
                )
              })}
            </Box>
          )}
        </Box>
      ) : (

      /* Mode Arbre : vue hiérarchique */
      <>
        {filteredClusters.length === 0 && search.trim() ? (
          <Box sx={{ p: 2, textAlign: 'center' }}>
            <Typography variant='body2' sx={{ opacity: 0.6 }}>
              {t('common.noResults')} &quot;{search}&quot;
            </Typography>
          </Box>
        ) : null}

        {/* ── Proxmox VE Section ── */}
        {filteredClusters.length > 0 && (
          <Box
            onClick={() => onSelect({ type: 'root', id: 'root' })}
            sx={{
              display: 'flex', alignItems: 'center', gap: 1, px: 1.5, py: 0.75,
              bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)',
              borderTop: '1px solid', borderBottom: '1px solid', borderColor: 'divider',
              cursor: 'pointer', '&:hover': { bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.09)' : 'rgba(0,0,0,0.09)' },
            }}
          >
            <Box
              onClick={(e) => { e.stopPropagation(); toggleSection('pve') }}
              sx={{ display: 'flex', alignItems: 'center', cursor: 'pointer', p: 0.25, mr: -0.25 }}
            >
              <i
                className={collapsedSections.has('pve') ? 'ri-add-line' : 'ri-subtract-line'}
                style={{ fontSize: 14, opacity: 0.7 }}
              />
            </Box>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              <img src={theme.palette.mode === 'dark' ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt="" style={{ width: 14, height: 14 }} />
              <Typography variant="body2" sx={{ fontWeight: 700 }}>{t('inventory.headerProxmoxVe')}</Typography>
            </Box>
            <Typography variant="caption" sx={{ opacity: 0.5 }}>
              ({(() => {
                const realClusters = filteredClusters.filter(c => c.isCluster).length
                const totalNodes = filteredClusters.reduce((acc, c) => acc + c.nodes.length, 0)
                return `${realClusters} clusters, ${totalNodes} PVE, ${allVms.length} VMs`
              })()})
            </Typography>
          </Box>
        )}

        <Collapse in={!collapsedSections.has('pve')}>
        <SimpleTreeView
          expansionTrigger="iconContainer"
          slots={{ expandIcon: () => <i className="ri-add-line" style={{ fontSize: 14, opacity: 0.5 }} />, collapseIcon: () => <i className="ri-subtract-line" style={{ fontSize: 14, opacity: 0.5 }} /> }}
          selectedItems={selectedItemId || ''}
          expandedItems={search.trim() ? expandedItems : manualExpandedItems}
          onExpandedItemsChange={(_event, itemIds) => {
            // MUI x-tree-view@8 can fire this on mount/render with the
            // tree's filtered set (e.g. when persisted expand IDs reference
            // TreeItems that have not yet been rendered because SSE data
            // hasn't arrived). Without this guard, the empty/filtered list
            // overwrites the freshly hydrated state and persists `[]` to
            // localStorage, which is the regression Trembler34 reported in
            // issue #301.
            if (!isHydrated) return
            if (!search.trim() && !programmaticExpand.current) setManualExpandedItems(itemIds)
            expandingRef.current = true
            requestAnimationFrame(() => { expandingRef.current = false })
          }}
          onSelectedItemsChange={(_event, ids) => {
            if (expandingRef.current) return
            const picked = Array.isArray(ids) ? ids[0] : ids

            if (!picked) return

            // Vérifier si c'est une VM en migration
            const itemStr = String(picked)

            if (itemStr.startsWith('vm:')) {
              // Format: vm:connId:node:type:vmid
              const parts = itemStr.split(':')

              if (parts.length >= 5) {
                const connId = parts[1]
                const vmid = parts[4]

                if (isVmMigrating(connId, vmid)) {
                  // VM en migration, ignorer la sélection
                  return
                }
              }
            }

            const sel = selectionFromItemId(itemStr)

            if (sel) onSelect(sel)
          }}
        >
        {treeClusters.map(clu => {
          // Shared VM leaf for the tenant-facing flat non-admin branch below
          // (it used to also serve a per-vDC tree root, removed — the vDC
          // grouping now lives in the `vms` view those tenants actually see,
          // see the per-vDC header rows further down). Carries showVmId/lock
          // like the provider/cluster branches.
          const renderTenantVmLeaf = (
            clu: TreeCluster,
            n: TreeCluster['nodes'][number],
            vm: TreeCluster['nodes'][number]['vms'][number]
          ) => {
            const vmKey = `${clu.connId}:${n.node}:${vm.type}:${vm.vmid}`
            const isMigrating = isVmMigrating(clu.connId, vm.vmid)
            const vmContent = (
              <TreeItem
                key={vmKey}
                itemId={`vm:${clu.connId}:${n.node}:${vm.type}:${vm.vmid}`}
                disabled={isMigrating}
                onContextMenu={(e) => !isMigrating && handleContextMenu(e, clu.connId, n.node, vm.type, vm.vmid, vm.name, vm.status, clu.isCluster, vm.template, clu.sshEnabled)}
                sx={{
                  opacity: isMigrating ? 0.5 : 1,
                  '& > .MuiTreeItem-content': {
                    cursor: isMigrating ? 'not-allowed' : 'pointer',
                  }
                }}
                label={
                  <VmItem
                    vmKey={vmKey}
                    connId={clu.connId}
                    connName={clu.name}
                    node={n.node}
                    vmType={vm.type}
                    vmid={vm.vmid}
                    name={vm.name}
                    status={vm.status}
                    cpu={vm.cpu}
                    mem={vm.mem}
                    maxmem={vm.maxmem}
                    template={vm.template}
                    isCluster={clu.isCluster}
                    isSelected={false}
                    isMigrating={isMigrating}
                    isPendingAction={isVmPendingAction(clu.connId, vm.vmid)}
                    isFavorite={favorites.has(vmKey)}
                    onFavoriteToggle={() => toggleFavorite(clu.connId, n.node, vm.type, vm.vmid, vm.name)}
                    onClick={() => {}}
                    onDoubleClick={() => openConsoleWindow(clu.connId, n.node, vm.type, vm.vmid)}
                    onContextMenu={() => {}}
                    variant="tree"
                    t={t}
                    tags={vm.tags ? String(vm.tags).split(';').filter(Boolean) : undefined}
                    showVmId={showVmId}
                    lock={vm.lock}
                  />
                }
              />
            )
            return isMigrating ? <Tooltip key={vmKey} title={t('audit.actions.migrate') + "..."} placement="right">{vmContent}</Tooltip> : vmContent
          }

          // Flatten when only 1 node is visible (standalone host, or tenant
          // scoped to a single node of a cluster) — no intermediate cluster
          // root in either case.
          if (singleNodeConnIds.has(clu.connId)) {
            const n = clu.nodes[0]

            
return (
              <TreeItem
                key={`${clu.connId}:${n.node}`}
                itemId={`node:${clu.connId}:${n.node}`}
                onContextMenu={(e) => handleNodeContextMenu(e, clu.connId, n.node, n.maintenance, clu.sshEnabled)}
                label={
                  <Tooltip
                    title={<NodeTooltipContent name={clu.name} status={n.status} cpu={n.cpu} mem={n.mem} maxmem={n.maxmem} maintenance={n.maintenance} />}
                    enterDelay={1000} enterNextDelay={1000} placement="right" slotProps={tooltipSlotProps}
                  >
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                    <NodeIcon status={n.status} maintenance={n.maintenance} size={16} />
                    <span style={{ fontSize: 13 }}>{clu.name}</span>
                    <span style={{ opacity: 0.5, fontSize: 11 }}>({n.vms.length})</span>
                    {clu.cephHealth && clu.cephHealth !== 'HEALTH_OK' && (
                      <Box component="span" sx={{ display: 'flex', alignItems: 'center', ml: 0.5 }}>
                        <i
                          className={clu.cephHealth === 'HEALTH_ERR' ? 'ri-close-circle-fill' : 'ri-alert-fill'}
                          style={{
                            fontSize: 14,
                            color: clu.cephHealth === 'HEALTH_ERR' ? '#f44336' : '#ff9800'
                          }}
                        />
                      </Box>
                    )}
                  </Box>
                  </Tooltip>
                }
              >
                {n.vms.map(vm => {
                  const vmKey = `${clu.connId}:${n.node}:${vm.type}:${vm.vmid}`
                  const isMigrating = isVmMigrating(clu.connId, vm.vmid)
                  const vmContent = (
                  <TreeItem
                    key={vmKey}
                    itemId={`vm:${clu.connId}:${n.node}:${vm.type}:${vm.vmid}`}
                    disabled={isMigrating}
                    onContextMenu={(e) => !isMigrating && handleContextMenu(e, clu.connId, n.node, vm.type, vm.vmid, vm.name, vm.status, clu.isCluster, vm.template, clu.sshEnabled)}
                    sx={{
                      opacity: isMigrating ? 0.5 : 1,
                      cursor: isMigrating ? 'not-allowed' : 'pointer',
                      '& > .MuiTreeItem-content': {
                        cursor: isMigrating ? 'not-allowed' : 'pointer',
                      }
                    }}
                    label={
                      <VmItem
                        vmKey={vmKey}
                        connId={clu.connId}
                        connName={clu.name}
                        node={n.node}
                        vmType={vm.type}
                        vmid={vm.vmid}
                        name={vm.name}
                        status={vm.status}
                        cpu={vm.cpu}
                        mem={vm.mem}
                        maxmem={vm.maxmem}
                        template={vm.template}
                        isCluster={clu.isCluster}
                        isSelected={false}
                        isMigrating={isMigrating}
                        isPendingAction={isVmPendingAction(clu.connId, vm.vmid)}
                        isFavorite={favorites.has(vmKey)}
                        onFavoriteToggle={() => toggleFavorite(clu.connId, n.node, vm.type, vm.vmid, vm.name)}
                        onClick={() => {}}
                        onDoubleClick={() => openConsoleWindow(clu.connId, n.node, vm.type, vm.vmid)}
                        onContextMenu={() => {}}
                        variant="tree"
                        t={t}
                        tags={vm.tags ? String(vm.tags).split(';').filter(Boolean) : undefined}
                        showVmId={showVmId}
                        lock={vm.lock}
                      />
                    }
                  />
                  )
                  return isMigrating ? <Tooltip key={vmKey} title={t('audit.actions.migrate') + "..."} placement="right">{vmContent}</Tooltip> : vmContent
                })}
              </TreeItem>
            )
          }

          // Vue plate : un tenant vDC ne voit jamais le cluster dont il est une
          // tranche (c'est l'abstraction), et un utilisateur cantonné à un pool,
          // un tag ou des VMs n'a pas à voir la topologie. Les autres (provider
          // et MSP avec une portée infra) ont le cluster comme niveau au-dessus
          // des nodes.
          if (!showClusterLevel) {
            return clu.nodes.map(n => (
              <TreeItem
                key={`${clu.connId}:${n.node}`}
                itemId={`node:${clu.connId}:${n.node}`}
                onContextMenu={(e) => handleNodeContextMenu(e, clu.connId, n.node, n.maintenance, clu.sshEnabled)}
                label={
                  <Tooltip
                    title={<NodeTooltipContent name={n.node} status={n.status} cpu={n.cpu} mem={n.mem} maxmem={n.maxmem} maintenance={n.maintenance} />}
                    enterDelay={1000} enterNextDelay={1000} placement="right" slotProps={tooltipSlotProps}
                  >
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                    <NodeIcon status={n.status} maintenance={n.maintenance} size={16} />
                    <span style={{ fontSize: 13 }}>{n.node}</span>
                    <span style={{ opacity: 0.5, fontSize: 11 }}>({n.vms.length})</span>
                  </Box>
                  </Tooltip>
                }
              >
                {n.vms.map(vm => renderTenantVmLeaf(clu, n, vm))}
              </TreeItem>
            ))
          }

          // Pour un cluster (multi-nodes), on affiche le cluster puis les nodes
          return (
            <TreeItem
              key={clu.connId}
              itemId={`cluster:${clu.connId}`}
              onContextMenu={(e) => {
                e.preventDefault()
                e.stopPropagation()
                setClusterContextMenu({ mouseX: e.clientX, mouseY: e.clientY, connId: clu.connId, name: clu.name, nodes: clu.nodes })
              }}
              label={
                <Tooltip
                  title={<ClusterTooltipContent name={clu.name} nodes={clu.nodes} />}
                  enterDelay={1000} enterNextDelay={1000} placement="right" slotProps={tooltipSlotProps}
                >
                <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
                  <ClusterIcon nodes={clu.nodes} />
                  <span style={{ fontSize: 13 }}>{clu.name}</span>
                  {clu.cephHealth && clu.cephHealth !== 'HEALTH_OK' && (
                    <Box component="span" sx={{ display: 'flex', alignItems: 'center' }}>
                      <i
                        className={clu.cephHealth === 'HEALTH_ERR' ? 'ri-close-circle-fill' : 'ri-alert-fill'}
                        style={{
                          fontSize: 14,
                          color: clu.cephHealth === 'HEALTH_ERR' ? '#f44336' : '#ff9800'
                        }}
                      />
                    </Box>
                  )}
                </Box>
                </Tooltip>
              }
            >
              {clu.nodes.map(n => (
                <TreeItem
                  key={`${clu.connId}:${n.node}`}
                  itemId={`node:${clu.connId}:${n.node}`}
                  onContextMenu={(e) => handleNodeContextMenu(e, clu.connId, n.node, n.maintenance, clu.sshEnabled)}
                  label={
                    <Tooltip
                      title={<NodeTooltipContent name={n.node} status={n.status} cpu={n.cpu} mem={n.mem} maxmem={n.maxmem} maintenance={n.maintenance} />}
                      enterDelay={1000} enterNextDelay={1000} placement="right" slotProps={tooltipSlotProps}
                    >
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                      <NodeIcon status={n.status} maintenance={n.maintenance} size={16} />
                      <span style={{ fontSize: 13 }}>{n.node}</span>
                      <span style={{ opacity: 0.5, fontSize: 11 }}>({n.vms.length})</span>
                    </Box>
                    </Tooltip>
                  }
                >
                  {n.vms.map(vm => {
                    const vmKey = `${clu.connId}:${n.node}:${vm.type}:${vm.vmid}`
                    const isMigrating = isVmMigrating(clu.connId, vm.vmid)
                    const vmContent = (
                    <TreeItem
                      key={vmKey}
                      itemId={`vm:${clu.connId}:${n.node}:${vm.type}:${vm.vmid}`}
                      disabled={isMigrating}
                      onContextMenu={(e) => !isMigrating && handleContextMenu(e, clu.connId, n.node, vm.type, vm.vmid, vm.name, vm.status, clu.isCluster, vm.template, clu.sshEnabled)}
                      sx={{
                        opacity: isMigrating ? 0.5 : 1,
                        '& > .MuiTreeItem-content': {
                          cursor: isMigrating ? 'not-allowed' : 'pointer',
                        }
                      }}
                      label={
                        <VmItem
                          vmKey={vmKey}
                          connId={clu.connId}
                          connName={clu.name}
                          node={n.node}
                          vmType={vm.type}
                          vmid={vm.vmid}
                          name={vm.name}
                          status={vm.status}
                          cpu={vm.cpu}
                          mem={vm.mem}
                          maxmem={vm.maxmem}
                          template={vm.template}
                          isCluster={clu.isCluster}
                          isSelected={false}
                          isMigrating={isMigrating}
                          isPendingAction={isVmPendingAction(clu.connId, vm.vmid)}
                          isFavorite={favorites.has(vmKey)}
                          onFavoriteToggle={() => toggleFavorite(clu.connId, n.node, vm.type, vm.vmid, vm.name)}
                          onClick={() => {}}
                          onDoubleClick={() => openConsoleWindow(clu.connId, n.node, vm.type, vm.vmid)}
                          onContextMenu={() => {}}
                          variant="tree"
                          t={t}
                          tags={vm.tags ? String(vm.tags).split(';').filter(Boolean) : undefined}
                          showVmId={showVmId}
                          lock={vm.lock}
                        />
                      }
                    />
                    )
                    return isMigrating ? <Tooltip key={vmKey} title={t('audit.actions.migrate') + "..."} placement="right">{vmContent}</Tooltip> : vmContent
                  })}
                </TreeItem>
              ))}
            </TreeItem>
          )
        })}
        </SimpleTreeView>
        </Collapse>
      </>
      )}

      {/* ── Proxmox Storage Section ── Hidden for tenants on shared clusters
          to avoid leaking other tenants' VMID metadata via shared Ceph / NFS
          / ZFS volume listings. Provider keeps full visibility. */}
      {(viewMode === 'tree' || (viewMode === 'vms' && isProviderTenant)) && clusterStorages.length > 0 && (
        <>
          <Box
            onClick={() => onSelect({ type: 'storage-root', id: 'storage-root' })}
            sx={{
              display: 'flex', alignItems: 'center', gap: 1, px: 1.5, py: 0.75,
              bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)',
              borderTop: '1px solid', borderBottom: '1px solid', borderColor: 'divider',
              cursor: 'pointer', '&:hover': { bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.09)' : 'rgba(0,0,0,0.09)' },
            }}
          >
            <Box
              onClick={(e) => { e.stopPropagation(); toggleSection('storage') }}
              sx={{ display: 'flex', alignItems: 'center', cursor: 'pointer', p: 0.25, mr: -0.25 }}
            >
              <i className={collapsedSections.has('storage') ? 'ri-add-line' : 'ri-subtract-line'} style={{ fontSize: 14, opacity: 0.7 }} />
            </Box>
            <i className="ri-database-2-fill" style={{ fontSize: 14, opacity: 0.7 }} />
            <Typography variant="body2" sx={{ fontWeight: 700 }}>STORAGE</Typography>
            <Typography variant="caption" sx={{ opacity: 0.5 }}>
              ({clusterStorages.reduce((acc, cs) => acc + (cs.sharedStorages?.length ?? 0) + (cs.nodes ?? []).reduce((a, n) => a + n.storages.length, 0), 0)})
            </Typography>
          </Box>
          <Collapse in={!collapsedSections.has('storage')}>
          <SimpleTreeView
            expansionTrigger="iconContainer"
            slots={{ expandIcon: () => <i className="ri-add-line" style={{ fontSize: 14, opacity: 0.5 }} />, collapseIcon: () => <i className="ri-subtract-line" style={{ fontSize: 14, opacity: 0.5 }} /> }}
            selectedItems={selectedItemId || ''}
            expandedItems={storageExpandedItems}
            onExpandedItemsChange={(_event, itemIds) => {
              if (!isHydrated) return
              setStorageExpandedItems(itemIds)
              expandingRef.current = true
              requestAnimationFrame(() => { expandingRef.current = false })
            }}
            onSelectedItemsChange={(_event, ids) => {
              if (expandingRef.current) return
              const picked = Array.isArray(ids) ? ids[0] : ids
              if (!picked) return
              const sel = selectionFromItemId(String(picked))
              if (sel) onSelect(sel)
            }}
          >
          {clusterStorages.map(cs => {
            const isCeph = (type: string) => type === 'rbd' || type === 'cephfs'
            const storageIcon = (type: string) => {
              if (isCeph(type)) return '' // handled by <img>
              if (type === 'nfs' || type === 'cifs') return 'ri-folder-shared-fill'
              if (type === 'zfspool' || type === 'zfs') return 'ri-stack-fill'
              if (type === 'lvm' || type === 'lvmthin') return 'ri-hard-drive-2-fill'
              if (type === 'dir') return 'ri-folder-fill'
              return 'ri-hard-drive-fill'
            }
            const storageColor = (type: string) => {
              if (type === 'nfs' || type === 'cifs') return '#3498db'
              if (type === 'zfspool' || type === 'zfs') return '#2ecc71'
              if (type === 'lvm' || type === 'lvmthin') return '#e67e22'
              return '#95a5a6'
            }
            const storageLabel = (s: TreeStorageItem) => (
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, width: '100%' }}>
                {isCeph(s.type)
                  ? <img src="/images/ceph-logo.svg" alt="" width={14} height={14} style={{ flexShrink: 0, opacity: 0.8 }} />
                  : <i className={storageIcon(s.type)} style={{ fontSize: 14, color: storageColor(s.type), opacity: 0.8, flexShrink: 0 }} />
                }
                <span style={{ fontSize: 13 }}>{s.storage}</span>
                <span style={{ opacity: 0.4, fontSize: 10, flexShrink: 0 }}>{s.type}</span>
                {s.total > 0 && (
                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.5, ml: 'auto', flexShrink: 0 }}>
                    <Box sx={{ width: 30, height: 3, bgcolor: 'action.hover', borderRadius: 1, overflow: 'hidden' }}>
                      <Box sx={{ width: `${s.usedPct}%`, height: '100%', bgcolor: s.usedPct > 90 ? 'error.main' : s.usedPct > 70 ? 'warning.main' : 'success.main' }} />
                    </Box>
                    <span style={{ fontSize: 10, opacity: 0.5 }}>{s.usedPct}%</span>
                  </Box>
                )}
              </Box>
            )

            // STORAGE section is flat: one root entry per node (no cluster
            // wrapper), matching native Proxmox VE storage tree. Shared
            // cluster storages are shown once, before the per-node list.
            const sharedItems = (cs.sharedStorages ?? []).map(s => (
              <TreeItem
                key={`storage:${cs.connId}:${s.storage}`}
                itemId={`storage:${cs.connId}:${s.storage}`}
                label={storageLabel(s)}
              />
            ))
            // Per-node sub-trees expose host names — only render in 'tree'
            // mode (provider view). The 'vms' mode (tenant or flat) keeps
            // shared storages only, consistent with the node abstraction.
            const nodeItems = viewMode === 'tree'
              ? (cs.nodes ?? []).filter(n => n.storages.length > 0).map(n => (
                <TreeItem
                  key={`storage-node:${cs.connId}:${n.node}`}
                  itemId={`storage-node:${cs.connId}:${n.node}`}
                  label={
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                      <NodeIcon status={n.status} size={16} />
                      <span style={{ fontSize: 13, opacity: n.status === 'online' ? 1 : 0.5 }}>{n.node}</span>
                      <span style={{ opacity: 0.4, fontSize: 11 }}>({n.storages.length})</span>
                    </Box>
                  }
                >
                  {n.storages.map(s => (
                    <TreeItem
                      key={`storage:${cs.connId}:${s.storage}:${n.node}`}
                      itemId={`storage:${cs.connId}:${s.storage}:${n.node}`}
                      label={storageLabel(s)}
                    />
                  ))}
                </TreeItem>
              ))
              : []
            return [...sharedItems, ...nodeItems]
          })}
          </SimpleTreeView>
          </Collapse>
        </>
      )}

      {/* ── Network Section ── visible to tenants too (hosts the VNets
           management UI; bridge/VLAN topology underneath stays scoped to
           connections the caller can access). 'vms' mode is the default for
           non-provider tenants since infra modes are hidden by useRBAC-
           ScopeProfile, so we accept both 'tree' and 'vms'. */}
      {(viewMode === 'tree' || viewMode === 'vms') && clusters.length > 0 && (
        <>
          <Box
            onClick={() => onSelect({ type: 'network-root', id: 'network-root' })}
            sx={{
              display: 'flex', alignItems: 'center', gap: 1, px: 1.5, py: 0.75,
              bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)',
              borderTop: '1px solid', borderBottom: '1px solid', borderColor: 'divider',
              cursor: 'pointer', '&:hover': { bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.09)' : 'rgba(0,0,0,0.09)' },
            }}
          >
            <Box
              onClick={(e) => {
                e.stopPropagation()
                if (isFullClusterView) {
                  if (!networkFetchedRef.current) {
                    networkFetchedRef.current = true
                    fetchNetworks()
                  }
                } else if (!tenantVnetsFetchedRef.current) {
                  tenantVnetsFetchedRef.current = true
                  void fetchTenantVnets()
                }
                toggleNetSection('network')
              }}
              sx={{ display: 'flex', alignItems: 'center', cursor: 'pointer', p: 0.25, mr: -0.25 }}
            >
              <i
                className={expandedNetSections.has('network') ? 'ri-subtract-line' : 'ri-add-line'}
                style={{ fontSize: 14, opacity: 0.7 }}
              />
            </Box>
            <i className="ri-router-fill" style={{ fontSize: 14, opacity: 0.7 }} />
            <Typography variant="body2" sx={{ fontWeight: 700 }}>NETWORK</Typography>
            {isFullClusterView && (networkData.length > 0 || networkVlans.length > 0) && (
              <Typography variant="caption" sx={{ opacity: 0.5 }}>
                ({new Set([
                  ...networkData.flatMap(v => v.nets.filter(n => n.tag != null).map(n => n.tag as number)),
                  ...networkVlans.map(v => v.tag),
                ]).size} VLANs)
              </Typography>
            )}
            {isFullClusterView && networkSdnVnets.length > 0 && (
              <Typography variant="caption" sx={{ opacity: 0.5 }}>
                ({new Set(networkSdnVnets.map(v => v.vnet)).size} VNets)
              </Typography>
            )}
            {!isFullClusterView && visibleTenantVnets.length > 0 && (
              <Typography variant="caption" sx={{ opacity: 0.5 }}>
                ({visibleTenantVnets.length} VNet{visibleTenantVnets.length > 1 ? 's' : ''})
              </Typography>
            )}
          </Box>
          <Collapse in={expandedNetSections.has('network')}>
            {/* Tenant view: skip the bridge / VLAN walk and show VNets only.
                Each VNet is a direct leaf under the Network section, optionally
                grouped by vDC name when there are multiple vDCs. */}
            {!isFullClusterView ? (
              tenantVnetsLoading ? (
                <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', py: 2 }}>
                  <CircularProgress size={16} />
                  <Typography variant="caption" sx={{ ml: 1, opacity: 0.5 }}>Loading VNets...</Typography>
                </Box>
              ) : !tenantVnetGrouping && visibleTenantVnets.length === 0 && tenantVnetsFetchedRef.current ? (
                <Box sx={{ py: 2, textAlign: 'center' }}>
                  <Typography variant="caption" sx={{ opacity: 0.4 }}>No VNets yet</Typography>
                </Box>
              ) : (
                <SimpleTreeView
                  expansionTrigger="iconContainer"
                  slots={{ expandIcon: () => <i className="ri-add-line" style={{ fontSize: 14, opacity: 0.5 }} />, collapseIcon: () => <i className="ri-subtract-line" style={{ fontSize: 14, opacity: 0.5 }} /> }}
                  selectedItems={selectedItemId || ''}
                  expandedItems={effectiveNetworkExpanded}
                  onExpandedItemsChange={handleNetworkExpandedChange}
                  onSelectedItemsChange={(_event, ids) => {
                    if (expandingRef.current) return
                    const picked = Array.isArray(ids) ? ids[0] : ids
                    if (!picked) return
                    const sel = selectionFromItemId(String(picked))
                    if (sel) onSelect(sel)
                  }}
                >
                  {tenantVnetGrouping ? (
                    <>
                      {tenantVnetGrouping.groups.map((g) => (
                        <TreeItem
                          key={`tvnetgrp:${g.vdcId}`}
                          itemId={`tvnetgrp:${g.vdcId}`}
                          label={
                            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, py: 0.25 }}>
                              <i className="ri-cloud-line" style={{ fontSize: 14, opacity: 0.7 }} />
                              <Typography variant="body2" sx={{ fontWeight: 700, fontSize: 13 }}>{g.vdcName}</Typography>
                              <span style={{ opacity: 0.5, fontSize: 11 }}>({g.vnets.length})</span>
                            </Box>
                          }
                        >
                          {g.vnets.map((v) => renderTvnetLeaf(v))}
                        </TreeItem>
                      ))}
                      {tenantVnetGrouping.unmapped.map((v) => renderTvnetLeaf(v))}
                    </>
                  ) : (
                    visibleTenantVnets.map((v) => renderTvnetLeaf(v))
                  )}
                </SimpleTreeView>
              )
            ) : networkLoading ? (
              <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'center', py: 2 }}>
                <CircularProgress size={16} />
                <Typography variant="caption" sx={{ ml: 1, opacity: 0.5 }}>Loading networks...</Typography>
              </Box>
            ) : networkTree.length === 0 && networkFetchedRef.current ? (
              <Box sx={{ py: 2, textAlign: 'center' }}>
                <Typography variant="caption" sx={{ opacity: 0.4 }}>No network data</Typography>
              </Box>
            ) : (
              <SimpleTreeView
                expansionTrigger="iconContainer"
            slots={{ expandIcon: () => <i className="ri-add-line" style={{ fontSize: 14, opacity: 0.5 }} />, collapseIcon: () => <i className="ri-subtract-line" style={{ fontSize: 14, opacity: 0.5 }} /> }}
                selectedItems={selectedItemId || ''}
                expandedItems={effectiveNetworkExpanded}
                onExpandedItemsChange={handleNetworkExpandedChange}
                onSelectedItemsChange={(_event, ids) => {
                  if (expandingRef.current) return
                  const picked = Array.isArray(ids) ? ids[0] : ids
                  if (!picked) return
                  const sel = selectionFromItemId(String(picked))
                  if (sel) onSelect(sel)
                }}
              >
              {networkTree.map(({ connId: cId, connName, nodes }) => (
                <TreeItem
                  key={`net-conn:${cId}`}
                  itemId={`net-conn:${cId}`}
                  label={
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                      <ClusterIcon nodes={clusters.find(c => c.connId === cId)?.nodes || []} />
                      <Typography variant="body2" sx={{ fontSize: 13 }}>{connName}</Typography>
                      <Typography variant="caption" sx={{ opacity: 0.4, fontSize: 11 }}>({nodes.length} nodes)</Typography>
                    </Box>
                  }
                >
                  {nodes.map(({ node, bridges: nodeBridges, vlans, vnets, totalVlans, totalVms, totalBridges, totalVnets }) => {
                    const nodeStatus = clusters.find(c => c.connId === cId)?.nodes.find(n => n.node === node)?.status
                    const nodeCountLabel = [
                      totalBridges > 0 ? `${totalBridges} bridge${totalBridges > 1 ? 's' : ''}` : '',
                      totalVlans > 0 ? `${totalVlans} VLAN${totalVlans > 1 ? 's' : ''}` : '',
                      totalVnets > 0 ? `${totalVnets} VNet${totalVnets > 1 ? 's' : ''}` : '',
                      totalVms > 0 ? `${totalVms} VM${totalVms > 1 ? 's' : ''}` : '',
                    ].filter(Boolean).join(', ')
                    return (
                    <TreeItem
                      key={`net-node:${cId}:${node}`}
                      itemId={`net-node:${cId}:${node}`}
                      label={
                        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                          <NodeIcon status={nodeStatus || 'online'} size={16} />
                          <span style={{ fontSize: 13 }}>{node}</span>
                          {nodeCountLabel && (
                            <span style={{ opacity: 0.4, fontSize: 11 }}>({nodeCountLabel})</span>
                          )}
                        </Box>
                      }
                    >
                      {nodeBridges.map((b) => (
                        <TreeItem
                          key={`net-bridge:${cId}:${node}:${b.iface}:${b.tag ?? 'untagged'}`}
                          itemId={`net-bridge:${cId}:${node}:${b.iface}:${b.tag ?? 'untagged'}`}
                          label={
                            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                              <i className="ri-share-line" style={{ fontSize: 14, opacity: 0.5 }} />
                              <span style={{ fontSize: 13 }}>{bridgeLabel(networkVnetAliases[cId], b.iface)}</span>
                            </Box>
                          }
                        />
                      ))}
                      {vlans.map(({ tag, entries }) => (
                        <TreeItem
                          key={`net-vlan:${cId}:${node}:${tag}`}
                          itemId={`net-vlan:${cId}:${node}:${tag}`}
                          label={
                            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                              <i className={tag === 'untagged' ? 'ri-link-unlink' : 'ri-wifi-line'} style={{ fontSize: 14, opacity: 0.5 }} />
                              <span style={{ fontSize: 13 }}>
                                {tag === 'untagged' ? 'Untagged' : `VLAN ${tag}`}
                              </span>
                              <span style={{ opacity: 0.4, fontSize: 11 }}>({entries.length})</span>
                            </Box>
                          }
                        >
                          {entries.map(({ vm, netId, bridge }) => {
                            const vmKey = `${vm.connId}:${vm.node}:${vm.type}:${vm.vmid}`
                            return (
                              <TreeItem
                                key={`${vmKey}-${netId}-${tag}`}
                                itemId={`vm:${vmKey}:${netId}:${tag}`}
                                label={
                                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                                    <StatusIcon status={vm.status} type="vm" vmType={vm.type} />
                                    <Typography variant="body2" sx={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                      {vm.name}
                                    </Typography>
                                    <span style={{ opacity: 0.4, fontSize: 11 }}>
                                      {vm.vmid}
                                    </span>
                                    <span style={{ opacity: 0.4, fontSize: 10 }}>
                                      {bridgeLabel(networkVnetAliases[cId], bridge)}
                                    </span>
                                  </Box>
                                }
                              />
                            )
                          })}
                        </TreeItem>
                      ))}
                      {vnets.map(({ vnet, entries }) => {
                        const seg = sdnSegmentLabel(vnet)
                        return (
                        <TreeItem
                          key={`net-vnet:${cId}:${node}:${vnet.vnet}`}
                          itemId={`net-vnet:${cId}:${node}:${vnet.vnet}`}
                          label={
                            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                              <i className="ri-git-branch-line" style={{ fontSize: 14, opacity: 0.5 }} />
                              <span style={{ fontSize: 13 }}>{vnet.alias || vnet.vnet}</span>
                              {seg && <span style={{ opacity: 0.55, fontSize: 11 }}>{seg}</span>}
                              <span style={{ opacity: 0.4, fontSize: 11 }}>({entries.length})</span>
                            </Box>
                          }
                        >
                          {entries.map(({ vm, netId, bridge }) => {
                            const vmKey = `${vm.connId}:${vm.node}:${vm.type}:${vm.vmid}`
                            return (
                              <TreeItem
                                key={`${vmKey}-${netId}-${vnet.vnet}`}
                                itemId={`vm:${vmKey}:${netId}:${vnet.vnet}`}
                                label={
                                  <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                                    <StatusIcon status={vm.status} type="vm" vmType={vm.type} />
                                    <Typography variant="body2" sx={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                      {vm.name}
                                    </Typography>
                                    <span style={{ opacity: 0.4, fontSize: 11 }}>{vm.vmid}</span>
                                    <span style={{ opacity: 0.4, fontSize: 10 }}>{bridgeLabel(networkVnetAliases[cId], bridge)}</span>
                                  </Box>
                                }
                              />
                            )
                          })}
                        </TreeItem>
                      )})}
                    </TreeItem>
                  )})}
                </TreeItem>
              ))}
              </SimpleTreeView>
            )}
            {networkFailedConnIds.length > 0 && networkFailedConnIds.map((failedId) => {
              const connName = clusters.find(c => c.connId === failedId)?.name || failedId
              return (
                <Box
                  key={`net-fail:${failedId}`}
                  onClick={() => {
                    networkFetchedRef.current = true
                    fetchNetworks()
                  }}
                  sx={{
                    display: 'flex', alignItems: 'center', gap: 0.75,
                    px: 2, py: 0.5, cursor: 'pointer',
                    '&:hover': { bgcolor: 'action.hover' },
                  }}
                >
                  <i
                    className="ri-error-warning-line"
                    style={{ fontSize: 14, color: 'inherit' }}
                  />
                  <Typography
                    variant="caption"
                    sx={{ color: 'warning.main', fontSize: 12 }}
                  >
                    {connName}
                  </Typography>
                  <Typography
                    variant="caption"
                    sx={{ color: 'text.secondary', fontSize: 11, opacity: 0.7 }}
                  >
                    {t('inventory.networkLoadFailed')}
                  </Typography>
                </Box>
              )
            })}
          </Collapse>
        </>
      )}

      {/* ── PBS / Backup Section ── */}
      {(viewMode === 'tree' || viewMode === 'vms') && pbsServers.length > 0 && (
        <>
          <Box
            onClick={() => onSelect({ type: 'backup-root', id: 'backup-root' })}
            sx={{
              display: 'flex', alignItems: 'center', gap: 1, px: 1.5, py: 0.75,
              bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)',
              borderTop: '1px solid', borderBottom: '1px solid', borderColor: 'divider',
              cursor: 'pointer', '&:hover': { bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.09)' : 'rgba(0,0,0,0.09)' },
            }}
          >
            <Box
              onClick={(e) => { e.stopPropagation(); toggleSection('pbs') }}
              sx={{ display: 'flex', alignItems: 'center', cursor: 'pointer', p: 0.25, mr: -0.25 }}
            >
              <i className={collapsedSections.has('pbs') ? 'ri-add-line' : 'ri-subtract-line'} style={{ fontSize: 14, opacity: 0.7 }} />
            </Box>
            <i className="ri-hard-drive-2-fill" style={{ fontSize: 14, opacity: 0.7 }} />
            <Typography variant="body2" sx={{ fontWeight: 700 }}>BACKUP</Typography>
            <Typography variant="caption" sx={{ opacity: 0.5 }}>
              ({pbsServers.length} PBS, {pbsServers.reduce((acc, p) => acc + p.stats.backupCount, 0)} backups)
            </Typography>
          </Box>

          <Collapse in={!collapsedSections.has('pbs')}>
          <SimpleTreeView
            expansionTrigger="iconContainer"
            slots={{ expandIcon: () => <i className="ri-add-line" style={{ fontSize: 14, opacity: 0.5 }} />, collapseIcon: () => <i className="ri-subtract-line" style={{ fontSize: 14, opacity: 0.5 }} /> }}
            selectedItems={selectedItemId || ''}
            expandedItems={effectiveBackupExpanded}
            onExpandedItemsChange={handleBackupExpandedChange}
            onSelectedItemsChange={(_event, ids) => {
              if (expandingRef.current) return
              const picked = Array.isArray(ids) ? ids[0] : ids
              if (!picked) return
              const sel = selectionFromItemId(String(picked))
              if (sel) onSelect(sel)
            }}
          >
          {pbsVdcGrouping ? (
            <>
              {pbsVdcGrouping.groups.map((g) => (
                <TreeItem
                  key={`pbsvdcgrp:${g.vdcId}`}
                  itemId={`pbsvdcgrp:${g.vdcId}`}
                  label={
                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, py: 0.25 }}>
                      <i className="ri-cloud-line" style={{ fontSize: 14, opacity: 0.7 }} />
                      <Typography variant="body2" sx={{ fontWeight: 700, fontSize: 13 }}>{g.vdcName}</Typography>
                      <span style={{ opacity: 0.5, fontSize: 11 }}>({g.entries.length})</span>
                    </Box>
                  }
                >
                  {/* A datastore bound by ≥2 vDCs (shared PBS target) is
                      listed under each — the count shown stays the
                      tenant-scope total for that datastore, the payload has
                      no per-vDC breakdown (accepted caveat). The vdcId
                      suffix only disambiguates the itemId across groups;
                      selectionFromItemId/helpers.ts still split on the
                      first two segments (connId, datastore name). */}
                  {g.entries.map(({ pbs, datastore: ds }) => (
                    <TreeItem
                      key={`datastore:${pbs.connId}:${ds.name}:${g.vdcId}`}
                      itemId={`datastore:${pbs.connId}:${ds.name}:${g.vdcId}`}
                      label={renderDatastoreLabel(ds)}
                    />
                  ))}
                </TreeItem>
              ))}
              {/* Datastores present in the payload but bound to no vDC
                  (defensive — e.g. a legacy PBS namespace never attached to
                  a vDC): kept in an ungrouped tail, as today. */}
              {(() => {
                const tailByPbs = new Map<string, { pbs: TreePbsServer; datastores: TreePbsDatastore[] }>()
                for (const { pbs, datastore } of pbsVdcGrouping.unmapped) {
                  const entry = tailByPbs.get(pbs.connId)
                  if (entry) entry.datastores.push(datastore)
                  else tailByPbs.set(pbs.connId, { pbs, datastores: [datastore] })
                }
                return [...tailByPbs.values()].map(({ pbs, datastores }) => (
                  <TreeItem
                    key={`pbs:${pbs.connId}`}
                    itemId={`pbs:${pbs.connId}`}
                    label={renderPbsLabel(pbs)}
                  >
                    {datastores.map((ds) => (
                      <TreeItem
                        key={`datastore:${pbs.connId}:${ds.name}`}
                        itemId={`datastore:${pbs.connId}:${ds.name}`}
                        label={renderDatastoreLabel(ds)}
                      />
                    ))}
                  </TreeItem>
                ))
              })()}
            </>
          ) : (
            pbsServers.map(pbs => (
              <TreeItem
                key={`pbs:${pbs.connId}`}
                itemId={`pbs:${pbs.connId}`}
                label={renderPbsLabel(pbs)}
              >
                {/* Datastores du serveur PBS */}
                {pbs.datastores.map(ds => (
                  <TreeItem
                    key={`datastore:${pbs.connId}:${ds.name}`}
                    itemId={`datastore:${pbs.connId}:${ds.name}`}
                    label={renderDatastoreLabel(ds)}
                  />
                ))}
              </TreeItem>
            ))
          )}
          </SimpleTreeView>
          </Collapse>
        </>
      )}

      {/* ── Migration Section ── */}
      {viewMode === 'tree' && externalHypervisors.length > 0 && (() => {
        const hypervisorConfig: Record<string, { label: string; icon: string; svgIcon?: string; vmIcon?: string; color: string }> = {
          vmware: { label: 'VMware ESXi', icon: 'ri-cloud-line', svgIcon: '/images/esxi-logo.svg', vmIcon: '/images/esxi-vm.svg', color: '#638C1C' },
          hyperv: { label: 'Microsoft Hyper-V', icon: 'ri-microsoft-line', svgIcon: '/images/hyperv-logo.svg', color: '#00BCF2' },
          xcpng: { label: 'XCP-NG', icon: 'ri-server-line', svgIcon: '/images/xcpng-logo.svg', color: '#00ADB5' },
          nutanix: { label: 'Nutanix AHV', icon: 'ri-database-2-line', svgIcon: '/images/nutanix-logo.svg', color: '#24B47E' },
        }

        // Apply the tree-wide search to the Migrations section too: filter each
        // connection's VMs by name, then drop connections with zero matches, then
        // drop hypervisor groups with zero surviving connections. Matches the
        // behaviour of the main PVE tree (see `allVms.filter(..., search)` earlier
        // in this component). Empty search = no filtering, everything shown.
        const q = search.trim().toLowerCase()
        const vmMatchesSearch = (vm: any): boolean => {
          if (!q) return true
          const hay = `${vm.name || ''} ${vm.vmid || ''} ${vm.guest_OS || vm.guestOS || ''}`.toLowerCase()
          return hay.includes(q)
        }
        const connMatchesSearch = (conn: any): boolean => {
          if (!q) return true
          // A connection "matches" when its own name matches (show all its VMs)
          // OR any of its VMs match (show only the matching VMs).
          if (`${conn.name || ''}`.toLowerCase().includes(q)) return true
          return (conn.vms || []).some((vm: any) => vmMatchesSearch(vm))
        }
        const filteredHypervisors = q
          ? externalHypervisors.filter(connMatchesSearch).map(conn => ({
              ...conn,
              // Only narrow the VM list when the connection itself didn't match by name;
              // if the connection name matches, show all its VMs so the user can see
              // what's inside without re-typing.
              vms: `${conn.name || ''}`.toLowerCase().includes(q)
                ? (conn.vms || [])
                : (conn.vms || []).filter(vmMatchesSearch),
            }))
          : externalHypervisors

        const grouped = filteredHypervisors.reduce<Record<string, typeof filteredHypervisors>>((acc, h) => {
          if (!acc[h.type]) acc[h.type] = []
          acc[h.type].push(h)
          return acc
        }, {})

        const totalExtVms = filteredHypervisors.reduce((acc, h) => acc + (h.vms?.length || 0), 0)

        // When search is active but nothing matches, skip the whole section
        // entirely. Avoids showing an empty "MIGRATIONS (0 hosts)" header.
        if (q && filteredHypervisors.length === 0) return null

        return (
          <>
            <Box
              onClick={() => onSelect({ type: 'migration-root', id: 'migration-root' })}
              sx={{
                display: 'flex', alignItems: 'center', gap: 1, px: 1.5, py: 0.75,
                bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)',
                borderTop: '1px solid', borderBottom: '1px solid', borderColor: 'divider',
                cursor: 'pointer', '&:hover': { bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.09)' : 'rgba(0,0,0,0.09)' },
              }}
            >
              <Box
                onClick={(e) => { e.stopPropagation(); toggleSection('migrate-ext') }}
                sx={{ display: 'flex', alignItems: 'center', cursor: 'pointer', p: 0.25, mr: -0.25 }}
              >
                <i className={collapsedSections.has('migrate-ext') ? 'ri-add-line' : 'ri-subtract-line'} style={{ fontSize: 14, opacity: 0.7 }} />
              </Box>
              <i className="ri-swap-box-line" style={{ fontSize: 14, opacity: 0.7 }} />
              <Typography variant="body2" sx={{ fontWeight: 700 }}>MIGRATIONS</Typography>
              <Typography variant="caption" sx={{ opacity: 0.5 }}>
                ({externalHypervisors.length} hosts{totalExtVms > 0 ? `, ${totalExtVms} VMs` : ''})
              </Typography>
            </Box>
            <Collapse in={!collapsedSections.has('migrate-ext')}>
              <SimpleTreeView
                expansionTrigger="iconContainer"
            slots={{ expandIcon: () => <i className="ri-add-line" style={{ fontSize: 14, opacity: 0.5 }} />, collapseIcon: () => <i className="ri-subtract-line" style={{ fontSize: 14, opacity: 0.5 }} /> }}
                selectedItems={selectedItemId || ''}
                expandedItems={(() => {
                  // When the user is searching, auto-expand the path to every
                  // surviving match: hypervisor-type group > connection > host
                  // group (if present) so the matching VMs are visible without
                  // the user clicking through the chevrons. Empty search falls
                  // back to the user's manual expansion state from localStorage.
                  if (!q) return migrationExpandedItems
                  const auto: string[] = []
                  for (const [type, conns] of Object.entries(grouped)) {
                    auto.push(`ext-type:${type}`)
                    for (const conn of conns) {
                      auto.push(`ext:${conn.id}`)
                      for (const vm of conn.vms || []) {
                        if (vm.vcenterHost) {
                          auto.push(`exthost:${conn.id}:${vm.vcenterHost}`)
                        }
                      }
                    }
                  }
                  return [...new Set([...migrationExpandedItems, ...auto])]
                })()}
                onExpandedItemsChange={(_event, itemIds) => {
                  if (!isHydrated) return
                  setMigrationExpandedItems(itemIds)
                  expandingRef.current = true
                  requestAnimationFrame(() => { expandingRef.current = false })
                }}
                onSelectedItemsChange={(_event, ids) => {
                  if (expandingRef.current) return
                  const picked = Array.isArray(ids) ? ids[0] : ids
                  if (!picked) return
                  const sel = selectionFromItemId(String(picked))
                  if (sel) onSelect(sel)
                }}
              >
              {Object.entries(grouped).map(([type, conns]) => {
                const cfg = hypervisorConfig[type] || { label: type, icon: 'ri-server-line', color: '#999' }
                const totalVms = conns.reduce((acc, c) => acc + (c.vms?.length || 0), 0)
                return (
                  <TreeItem
                    key={`ext-type:${type}`}
                    itemId={`ext-type:${type}`}
                    label={
                      <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                        {cfg.svgIcon ? <img src={cfg.svgIcon} alt="" width={14} height={14} style={{ opacity: 0.8 }} /> : <i className={cfg.icon} style={{ fontSize: 14, color: cfg.color, opacity: 0.8 }} />}
                        <span style={{ fontSize: 13 }}>{cfg.label}</span>
                        <span style={{ fontSize: 11, opacity: 0.5 }}>
                          ({conns.length}{totalVms > 0 ? `, ${totalVms} VMs` : ''})
                        </span>
                      </Box>
                    }
                  >
                    {conns.map(conn => {
                      // Render a single VM row as a TreeItem. Extracted so we can
                      // reuse it both directly under the connection (non-vCenter)
                      // and nested inside per-host groups (vCenter).
                      // Visual parity with Proxmox-side VMs: the hypervisor-specific
                      // VM icon (esxi-vm.svg / ri-computer-line) carries an
                      // overlaid status pastille (bottom-right dot), matching the
                      // <StatusIcon type='vm'> style used for PVE VMs elsewhere
                      // in this tree. Green=running, orange=paused/standby, red=stopped.
                      const renderVmItem = (vm: any) => {
                        const vmDotColor =
                          vm.status === 'running' ? '#4caf50' :
                          vm.status === 'paused' || vm.status === 'suspended' ? '#ed6c02' :
                          '#f44336'
                        return (
                          <TreeItem
                            key={`extvm:${conn.id}:${vm.vmid}`}
                            itemId={`extvm:${conn.id}:${vm.vmid}`}
                            label={
                              <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                                <Box component="span" sx={{ position: 'relative', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 14, height: 14, flexShrink: 0 }}>
                                  {cfg.vmIcon
                                    ? <img src={cfg.vmIcon} alt="" width={14} height={14} style={{ opacity: 0.7 }} />
                                    : <i className="ri-computer-line" style={{ fontSize: 14, opacity: 0.7 }} />
                                  }
                                  <Box sx={{
                                    position: 'absolute', bottom: -2, right: -3,
                                    width: 7, height: 7, borderRadius: '50%',
                                    bgcolor: vmDotColor,
                                    border: '1.5px solid', borderColor: 'background.paper',
                                    boxShadow: vm.status === 'running' ? `0 0 4px ${vmDotColor}` : 'none',
                                  }} />
                                </Box>
                                <span style={{ fontSize: 13 }}>{vm.name || vm.vmid}</span>
                              </Box>
                            }
                          />
                        )
                      }

                      // Group VMs by ESXi host when this is a vCenter connection.
                      // We detect "vCenter" by any VM carrying the `vcenterHost`
                      // metadata (set server-side by soapResolveHostInventoryPaths);
                      // standalone ESXi + Hyper-V + Nutanix + XCP-ng leave it empty
                      // and fall back to the flat layout we had before.
                      const allVms = conn.vms || []
                      const anyHostResolved = allVms.some((vm: any) => !!vm.vcenterHost)
                      let groupedByHost: [string, any[]][] = []
                      let unhostedVms: any[] = []
                      if (anyHostResolved) {
                        const map = new Map<string, any[]>()
                        for (const vm of allVms) {
                          const host = vm.vcenterHost || ''
                          if (!host) { unhostedVms.push(vm); continue }
                          if (!map.has(host)) map.set(host, [])
                          map.get(host)!.push(vm)
                        }
                        groupedByHost = [...map.entries()].sort(([a], [b]) => a.localeCompare(b))
                      }

                      return (
                        <TreeItem
                          key={`ext:${conn.id}`}
                          itemId={`ext:${conn.id}`}
                          label={
                            <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                              {cfg.svgIcon ? <img src={cfg.svgIcon} alt="" width={14} height={14} style={{ opacity: 0.8 }} /> : <i className={cfg.icon} style={{ fontSize: 14, color: cfg.color, opacity: 0.8 }} />}
                              <span style={{ fontSize: 13 }}>{conn.name}</span>
                              {/* Three mutually-exclusive states for the label suffix:
                                  1. vmsLoading   → spinner + "loading VMs…"
                                  2. vmsLoadError → red ✗ icon with the error as tooltip
                                  3. normal       → counter "(N hosts, M VMs)"
                                  The error branch replaces the spinner so a dead
                                  Nutanix/Hyper-V/XCP-ng host doesn't look like it's
                                  still trying — it clearly failed and the user can
                                  investigate or remove the connection. */}
                              {(conn as any).vmsLoading ? (
                                <>
                                  <CircularProgress size={10} thickness={5} sx={{ color: cfg.color, opacity: 0.7 }} />
                                  <span style={{ opacity: 0.5, fontSize: 11, fontStyle: 'italic' }}>
                                    loading VMs…
                                  </span>
                                </>
                              ) : (conn as any).vmsLoadError ? (
                                <Box
                                  component="span"
                                  sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}
                                  title={`Failed to load VMs: ${(conn as any).vmsLoadError}`}
                                >
                                  <i className="ri-close-circle-fill" style={{ fontSize: 12, color: '#f44336' }} />
                                  <span style={{ opacity: 0.6, fontSize: 11, color: '#f44336' }}>
                                    unreachable
                                  </span>
                                </Box>
                              ) : (
                                <span style={{ opacity: 0.5, fontSize: 11 }}>
                                  {anyHostResolved
                                    ? `(${groupedByHost.length} host${groupedByHost.length === 1 ? '' : 's'}, ${allVms.length} VMs)`
                                    : `(${allVms.length})`}
                                </span>
                              )}
                            </Box>
                          }
                        >
                          {anyHostResolved ? (
                            <>
                              {groupedByHost.map(([host, vms]) => {
                                // All VMs under the same host share the same
                                // vcenterHostStatus (resolved from the same
                                // HostSystem MOR), so we read it from the first
                                // VM. Default to 'unknown' if the SOAP resolution
                                // didn't return a status (e.g. orphaned host).
                                const hostStatus = (vms[0] as any)?.vcenterHostStatus || 'unknown'
                                const statusColor =
                                  hostStatus === 'ok' ? '#4caf50' :
                                  hostStatus === 'warn' ? '#ff9800' :
                                  hostStatus === 'crit' ? '#f44336' :
                                  '#9e9e9e' // unknown -> grey
                                const statusTitle =
                                  hostStatus === 'ok' ? 'Connected, powered on' :
                                  hostStatus === 'warn' ? 'Not responding or standby' :
                                  hostStatus === 'crit' ? 'Disconnected or powered off' :
                                  'Status unknown'
                                return (
                                <TreeItem
                                  key={`exthost:${conn.id}:${host}`}
                                  itemId={`exthost:${conn.id}:${host}`}
                                  label={
                                    <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75 }}>
                                      {/* Server icon with overlaid health dot, same
                                          pattern as <NodeIcon> for Proxmox hosts.
                                          Colour keyed to the host's runtime state
                                          resolved server-side from vCenter's
                                          runtime.connectionState + runtime.powerState. */}
                                      <Box
                                        component="span"
                                        title={statusTitle}
                                        sx={{ position: 'relative', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 16, height: 16, flexShrink: 0 }}
                                      >
                                        <i className="ri-server-line" style={{ fontSize: 16, opacity: 0.6 }} />
                                        <Box sx={{
                                          position: 'absolute', bottom: -2, right: -2,
                                          width: 8, height: 8, borderRadius: '50%',
                                          bgcolor: statusColor,
                                          border: '1.5px solid', borderColor: 'background.paper',
                                          boxShadow: hostStatus === 'ok' ? `0 0 4px ${statusColor}` : 'none',
                                        }} />
                                      </Box>
                                      <span style={{ fontSize: 13 }}>{host}</span>
                                      <span style={{ opacity: 0.5, fontSize: 11 }}>({vms.length})</span>
                                    </Box>
                                  }
                                >
                                  {vms.map(renderVmItem)}
                                </TreeItem>
                              )
                              })}
                              {unhostedVms.map(renderVmItem)}
                            </>
                          ) : (
                            allVms.map(renderVmItem)
                          )}
                        </TreeItem>
                      )
                    })}
                  </TreeItem>
                )
              })}
              </SimpleTreeView>
            </Collapse>
          </>
        )
      })()}

      {/* ── Kubernetes Section ── Enterprise-only. Clicking the header opens the
          Kubernetes dashboard (cluster cards + import). The section is expandable
          (caret on the left, mirroring MIGRATIONS) and lists imported clusters as
          child rows; each child opens its cluster detail. */}
      {viewMode === 'tree' && k8sAccess.showSection && (
        <>
          <Box
            onClick={() => onSelect({ type: 'kubernetes-root', id: 'kubernetes-root' })}
            sx={{
              display: 'flex', alignItems: 'center', gap: 1, px: 1.5, py: 0.75,
              bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(0,0,0,0.06)',
              borderTop: '1px solid', borderBottom: '1px solid', borderColor: 'divider',
              cursor: 'pointer', '&:hover': { bgcolor: theme.palette.mode === 'dark' ? 'rgba(255,255,255,0.09)' : 'rgba(0,0,0,0.09)' },
            }}
          >
            <Box
              onClick={(e) => { e.stopPropagation(); toggleSection('k8s') }}
              sx={{ display: 'flex', alignItems: 'center', cursor: 'pointer', p: 0.25, mr: -0.25 }}
            >
              <i className={collapsedSections.has('k8s') ? 'ri-add-line' : 'ri-subtract-line'} style={{ fontSize: 14, opacity: 0.7 }} />
            </Box>
            <img src="/images/kubernetes-logo.svg" alt="" width={14} height={14} style={{ opacity: 0.85 }} />
            <Typography variant="body2" sx={{ fontWeight: 700 }}>{t('kubernetes.sectionTitle').toUpperCase()}</Typography>
            {k8sClusters.length > 0 && <K8sSectionCounts clusters={k8sClusters.length} counts={k8sCounts} />}
            {k8sAccess.upsell && (
              <Tooltip title={t('license.addonChip')} enterDelay={1000} enterNextDelay={1000} placement="right" slotProps={tooltipSlotProps}>
                <i className="ri-puzzle-line" aria-label={t('license.addonChip')} style={{ fontSize: 13, opacity: 0.6, marginLeft: 'auto' }} />
              </Tooltip>
            )}
          </Box>
          <Collapse in={!collapsedSections.has('k8s')}>
            {k8sClusters.map(cluster => {
              const isDark = theme.palette.mode === 'dark'
              const selBg = isDark ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.08)'
              const hoverBg = isDark ? 'rgba(255,255,255,0.05)' : 'rgba(0,0,0,0.05)'
              // Health dot colour keyed to the cluster's last health probe.
              // green = healthy, orange = degraded/stale, red = unreachable/auth
              // failure, grey = unknown. Mirrors the host/VM status pastilles used
              // elsewhere in this tree. A never-checked cluster (integrating)
              // shows a tiny spinner instead of the dot.
              const dotColor = healthDotColor(cluster.healthState)
              // Cluster overview is selected only when no resource view is set.
              const clusterSelected = selected?.type === 'kubernetes-cluster' && selected.id === cluster.id && !selected.view
              const expanded = k8sExpanded.has(cluster.id)
              const nodeState = k8sNodes[cluster.id]
              return (
                <Box key={cluster.id}>
                  {/* Cluster row: caret + logo/pastille + name (click → overview) */}
                  <Box
                    onClick={() => onSelect({ type: 'kubernetes-cluster', id: cluster.id })}
                    sx={{
                      display: 'flex', alignItems: 'center', gap: 0.75,
                      pl: 3, pr: 1.5, py: 0.5, cursor: 'pointer',
                      bgcolor: clusterSelected ? selBg : 'transparent',
                      '&:hover': { bgcolor: hoverBg },
                    }}
                  >
                    <Box
                      onClick={(e) => { e.stopPropagation(); toggleK8sCluster(cluster.id) }}
                      sx={{ display: 'flex', alignItems: 'center', cursor: 'pointer', p: 0.25, mr: -0.25 }}
                    >
                      <i className={expanded ? 'ri-subtract-line' : 'ri-add-line'} style={{ fontSize: 13, opacity: 0.7 }} />
                    </Box>
                    {/* While its first health check runs, the cluster's own logo turns. */}
                    {isIntegrating(cluster) ? (
                      <Tooltip
                        title={t('kubernetes.health.integrating')}
                        enterDelay={1000} enterNextDelay={1000} placement="right" slotProps={tooltipSlotProps}
                      >
                        <K8sSpinner size={14} label={t('kubernetes.health.integrating')} />
                      </Tooltip>
                    ) : (
                      <Box sx={{ position: 'relative', width: 14, height: 14, flexShrink: 0 }}>
                        <img src="/images/kubernetes-logo.svg" alt="" width={14} height={14} style={{ opacity: 0.9, display: 'block' }} />
                        <Box sx={{
                          position: 'absolute', bottom: -1, right: -1, width: 6, height: 6,
                          borderRadius: '50%', bgcolor: dotColor, border: '1.5px solid', borderColor: 'background.paper',
                        }} />
                      </Box>
                    )}
                    <span style={{ fontSize: 13 }}>{cluster.name}</span>
                  </Box>

                  {/* Nodes shown directly under the cluster (like Proxmox
                      cluster → host); each node expands to the pods scheduled on
                      it. Fetched lazily when the cluster is expanded. */}
                  <Collapse in={expanded} unmountOnExit>
                    {nodeState?.loading && (
                      <Box sx={{ display: 'flex', alignItems: 'center', pl: 5.5, py: 0.4 }}>
                        <K8sSpinner size={12} />
                      </Box>
                    )}
                    {nodeState?.error && (
                      <Box
                        onClick={(e) => { e.stopPropagation(); k8sNodesFetched.current.delete(cluster.id); fetchK8sNodes(cluster.id, k8sTreeGroup(cluster.id)) }}
                        sx={{ pl: 5.5, py: 0.4, cursor: 'pointer', '&:hover': { bgcolor: hoverBg } }}
                      >
                        <Typography variant="caption" color="error">{t('common.error')}</Typography>
                      </Box>
                    )}
                    {nodeState?.items?.map(n => {
                      const nodeKey = `${cluster.id}/${n.name}`
                      const nExpanded = k8sNodeExpanded.has(nodeKey)
                      const podState = k8sPods[cluster.id]
                      const byNamespace = nodeState.kind === 'namespace'
                      const podsHere = (byNamespace ? podState?.byNamespace?.[n.name] : podState?.byNode?.[n.name]) ?? []
                      return (
                        <Box key={n.uid}>
                          {/* Node (or namespace) row: caret + icon + name */}
                          <Box
                            // A copy per click: picking the same row again reopens its panel.
                            onClick={() => onSelect({ type: 'kubernetes-cluster', id: cluster.id, view: nodeState.kind, item: { ...n } })}
                            sx={{
                              display: 'flex', alignItems: 'center', gap: 0.75,
                              pl: 5.5, pr: 1.5, py: 0.4, cursor: 'pointer',
                              '&:hover': { bgcolor: hoverBg },
                            }}
                          >
                            <Box
                              onClick={(e) => { e.stopPropagation(); toggleK8sNode(cluster.id, n.name) }}
                              sx={{ display: 'flex', alignItems: 'center', cursor: 'pointer', p: 0.25, m: -0.25 }}
                            >
                              <i className={nExpanded ? 'ri-subtract-line' : 'ri-add-line'} style={{ fontSize: 12, opacity: 0.6 }} />
                            </Box>
                            {byNamespace ? (
                              <i className="ri-stack-line" style={{ fontSize: 14, opacity: 0.75, flexShrink: 0 }} />
                            ) : (
                            <Box sx={{ position: 'relative', width: 15, height: 15, flexShrink: 0 }}>
                              {/* Node icon = the cluster's distro logo (k3s/Talos/RKE2, else Kubernetes) */}
                              <img
                                src={distroLogo(cluster.distro)}
                                alt=""
                                width={15}
                                height={15}
                                style={{ display: 'block', objectFit: 'contain', borderRadius: 2 }}
                              />
                              <Box sx={{
                                position: 'absolute', bottom: -2, right: -2, width: 7, height: 7, borderRadius: '50%',
                                bgcolor: nodeDotColor(n.summary?.ready), border: '1.5px solid', borderColor: 'background.paper',
                              }} />
                            </Box>
                            )}
                            <span style={{ fontSize: 12.5 }}>{n.name}</span>
                          </Box>

                          {/* Pods scheduled on this node: pod icon + phase pastille + name + namespace */}
                          <Collapse in={nExpanded} unmountOnExit>
                            {podState?.loading && (
                              <Box sx={{ display: 'flex', alignItems: 'center', pl: 11, py: 0.35 }}>
                                <K8sSpinner size={11} />
                              </Box>
                            )}
                            {podState?.error && (
                              <Box
                                onClick={(e) => { e.stopPropagation(); k8sPodsFetched.current.delete(cluster.id); fetchK8sPods(cluster.id) }}
                                sx={{ pl: 11, py: 0.35, cursor: 'pointer', '&:hover': { bgcolor: hoverBg } }}
                              >
                                <Typography variant="caption" color="error">{t('common.error')}</Typography>
                              </Box>
                            )}
                            {podsHere.map(p => (
                              <Box
                                key={p.uid}
                                onClick={() => onSelect({ type: 'kubernetes-cluster', id: cluster.id, view: 'pod', item: { ...p } })}
                                sx={{
                                  display: 'flex', alignItems: 'center', gap: 0.75,
                                  pl: 11, pr: 1.5, py: 0.3, cursor: 'pointer', minWidth: 0,
                                  '&:hover': { bgcolor: hoverBg },
                                }}
                              >
                                <Box sx={{ position: 'relative', width: 13, height: 13, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                                  <i className="ri-box-3-line" style={{ fontSize: 13, opacity: 0.7 }} />
                                  <Box sx={{
                                    position: 'absolute', bottom: -2, right: -2, width: 6, height: 6, borderRadius: '50%',
                                    bgcolor: podPhaseColor(p.summary?.phase), border: '1.5px solid', borderColor: 'background.paper',
                                  }} />
                                </Box>
                                <span style={{ fontSize: 11.5, whiteSpace: 'nowrap' }}>{p.name}</span>
                              </Box>
                            ))}
                            {podState && !podState.loading && !podState.error && !podState.truncated && podsHere.length === 0 && (
                              <Box sx={{ pl: 11, py: 0.35 }}>
                                <Typography variant="caption" sx={{ opacity: 0.5 }}>{t('kubernetes.explorer.charts.noPods')}</Typography>
                              </Box>
                            )}
                            {/* When the pod list is capped, this node's slice may be incomplete
                                (or empty only because it was cut off) - never show "no pods". */}
                            {podState?.truncated && (
                              <Box sx={{ pl: 11, py: 0.2 }}>
                                <Typography variant="caption" sx={{ opacity: 0.45 }}>{t('kubernetes.explorer.charts.incomplete')}</Typography>
                              </Box>
                            )}
                          </Collapse>
                        </Box>
                      )
                    })}
                  </Collapse>
                </Box>
              )
            })}
          </Collapse>
        </>
      )}

      </Box>
      <TreeDialogs
        contextMenu={contextMenu}
        handleCloseContextMenu={handleCloseContextMenu}
        actionBusy={actionBusy}
        handleVmAction={handleVmAction}
        unlocking={unlocking}
        vmActionConfirm={vmActionConfirm}
        setVmActionConfirm={setVmActionConfirm}
        executeVmAction={executeVmAction}
        vmActionError={vmActionError}
        setVmActionError={setVmActionError}
        cloneDialogOpen={cloneDialogOpen}
        setCloneDialogOpen={setCloneDialogOpen}
        cloneTarget={cloneTarget}
        setCloneTarget={setCloneTarget}
        handleCloneVm={handleCloneVm}
        allVms={allVms}
        templateDialogOpen={templateDialogOpen}
        setTemplateDialogOpen={setTemplateDialogOpen}
        templateTarget={templateTarget}
        setTemplateTarget={setTemplateTarget}
        convertingTemplate={convertingTemplate}
        handleConvertToTemplate={handleConvertToTemplate}
        migrateDialogOpen={migrateDialogOpen}
        setMigrateDialogOpen={setMigrateDialogOpen}
        migrateTarget={migrateTarget}
        setMigrateTarget={setMigrateTarget}
        setReloadTick={setReloadTick}
        snapshotDialogOpen={snapshotDialogOpen}
        setSnapshotDialogOpen={setSnapshotDialogOpen}
        snapshotTarget={snapshotTarget}
        setSnapshotTarget={setSnapshotTarget}
        snapshotName={snapshotName}
        setSnapshotName={setSnapshotName}
        snapshotDesc={snapshotDesc}
        setSnapshotDesc={setSnapshotDesc}
        snapshotVmstate={snapshotVmstate}
        setSnapshotVmstate={setSnapshotVmstate}
        creatingSnapshot={creatingSnapshot}
        executeSnapshot={executeSnapshot}
        backupDialogOpen={backupDialogOpen}
        setBackupDialogOpen={setBackupDialogOpen}
        backupTarget={backupTarget}
        setBackupTarget={setBackupTarget}
        backupStorages={backupStorages}
        backupStorage={backupStorage}
        setBackupStorage={setBackupStorage}
        backupMode={backupMode}
        setBackupMode={setBackupMode}
        backupCompress={backupCompress}
        setBackupCompress={setBackupCompress}
        backupLoading={backupLoading}
        executeBackupNow={executeBackupNow}
        snackbar={snackbar}
        setSnackbar={setSnackbar}
        unlockErrorDialog={unlockErrorDialog}
        setUnlockErrorDialog={setUnlockErrorDialog}
        shellDialog={shellDialog}
        setShellDialog={setShellDialog}
        tagDialog={tagDialog}
        setTagDialog={setTagDialog}
        tagDialogTags={tagDialogTags}
        setTagDialogTags={setTagDialogTags}
        clusterContextMenu={clusterContextMenu}
        setClusterContextMenu={setClusterContextMenu}
        openTagDialog={openTagDialog}
        nodeContextMenu={nodeContextMenu}
        handleCloseNodeContextMenu={handleCloseNodeContextMenu}
        handleMaintenanceClick={handleMaintenanceClick}
        handleBulkActionClick={handleBulkActionClick}
        handleOpenShell={handleOpenShell}
        onCreateVm={onCreateVm}
        onCreateLxc={onCreateLxc}
        onNodeAction={onNodeAction}
        clusters={clusters}
        isAdmin={isAdmin}
        maintenanceBusy={maintenanceBusy}
        maintenanceTarget={maintenanceTarget}
        setMaintenanceTarget={setMaintenanceTarget}
        maintenanceError={maintenanceError}
        handleMaintenanceConfirm={handleMaintenanceConfirm}
        getNodeVms={getNodeVms}
        getOtherNodes={getOtherNodes}
        bulkActionDialog={bulkActionDialog}
        setBulkActionDialog={setBulkActionDialog}
        handleBulkActionConfirm={handleBulkActionConfirm}
        handleTakeSnapshot={handleTakeSnapshot}
        handleBackupNow={handleBackupNow}
        handleOpenConsole={handleOpenConsole}
        handleUnlock={handleUnlock}
      />
      <Menu
        open={!!poolMenu}
        onClose={() => setPoolMenu(null)}
        anchorEl={poolMenu?.anchor}
        anchorReference={poolMenu?.anchor ? 'anchorEl' : 'anchorPosition'}
        anchorPosition={poolMenu && !poolMenu.anchor ? { top: poolMenu.mouseY ?? 0, left: poolMenu.mouseX ?? 0 } : undefined}
        slotProps={{ paper: { sx: contextMenuPaperSx } }}
      >
        {/* Même en-tête que le menu d'un invité : le pool, puis son nombre d'invités. */}
        <ContextMenuHeader
          icon={<MenuIcon name="ri-folder-fill" tone="primary.main" />}
          label={poolMenu?.path}
          hint={poolMenu?.count !== undefined ? String(poolMenu.count) : undefined}
        />
        {/* PVE limite l'imbrication à 3 niveaux */}
        {poolMenu && poolMenu.path.split('/').length < 3 && (
          <MenuItem onClick={() => { openCreatePool(poolMenu.path); setPoolMenu(null) }}>
            <ListItemIcon><MenuIcon name="ri-folder-add-line" tone="primary.main" /></ListItemIcon>
            <ListItemText>{t('inventory.createSubPool')}</ListItemText>
          </MenuItem>
        )}
        {/* Un pool vDC appartient au vDC : ses membres ne se changent pas d'ici,
            l'entrée reste visible, grisée, avec la raison. */}
        {poolMenu && (isVdcPool(poolMenu.path) ? (
          <Tooltip title={t('inventory.guestPoolVdc')} placement="right">
            <span>
              <MenuItem disabled>
                <ListItemIcon><MenuIcon name="ri-folder-user-line" tone="info.main" /></ListItemIcon>
                <ListItemText>{t('inventory.poolMembersMenu')}</ListItemText>
              </MenuItem>
            </span>
          </Tooltip>
        ) : (
          <MenuItem onClick={() => {
            setPoolMembersDialog({ poolid: poolMenu.path, owners: poolOwners.get(poolMenu.path) || [] })
            setPoolMenu(null)
          }}>
            <ListItemIcon><MenuIcon name="ri-folder-user-line" tone="info.main" /></ListItemIcon>
            <ListItemText>{t('inventory.poolMembersMenu')}</ListItemText>
          </MenuItem>
        ))}
        <MenuItem onClick={() => {
          if (poolMenu) setPoolDialog({ mode: 'edit', poolid: poolMenu.path, owners: poolOwners.get(poolMenu.path) || [] })
          setPoolMenu(null)
        }}>
          <ListItemIcon><MenuIcon name="ri-edit-line" tone="warning.main" /></ListItemIcon>
          <ListItemText>{t('inventory.editPoolComment')}</ListItemText>
        </MenuItem>
        <Divider />
        <MenuItem onClick={() => {
          if (poolMenu) setPoolDialog({ mode: 'delete', poolid: poolMenu.path, owners: poolOwners.get(poolMenu.path) || [] })
          setPoolMenu(null)
        }} sx={{ color: 'error.main' }}>
          <ListItemIcon><MenuIcon name="ri-delete-bin-line" tone="error.main" /></ListItemIcon>
          <ListItemText>{t('common.delete')}</ListItemText>
        </MenuItem>
      </Menu>
      {poolMemberSources && (
        <PoolMembersDialog
          state={poolMembersDialog}
          guests={poolMemberSources.guests}
          storages={poolMemberSources.storages}
          nodeStatus={poolMemberSources.nodeStatus}
          onClose={() => setPoolMembersDialog(null)}
          onDone={message => {
            setSnackbar({ open: true, message, severity: 'success' })
            setReloadTick(x => x + 1)
          }}
        />
      )}
      <PoolDialog
        state={poolDialog}
        onClose={() => setPoolDialog(null)}
        onDone={message => {
          setSnackbar({ open: true, message, severity: 'success' })
          setReloadTick(x => x + 1)
        }}
      />
    </Box>
  )
}

