// Types pour le système de widgets du dashboard

import type { ComponentType } from 'react'

import type { useTranslations } from 'next-intl'

import type { DashboardAlert } from '@/lib/alerts/dashboardAlertMerge'

import type { widgetColors } from './widgets/themeColors'

export type WidgetSize = 'small' | 'medium' | 'large'

/**
 * What a widget persists in its layout entry. Each widget reads its own keys;
 * the known ones are typed, the rest stay open because a saved layout may
 * carry keys of an older or newer widget version.
 */
export interface WidgetSettings {
  title?: string
  collapsed?: boolean
  selectedConnections?: string[]
  selectedClusters?: string[]
  selectedNodes?: string[]
  expanded?: string[]
  [key: string]: unknown
}

export type WidgetConfig = {
  id: string           // ID unique de l'instance du widget
  type: string         // Type du widget (ex: 'kpi-summary')
  x: number            // Position X dans la grille
  y: number            // Position Y dans la grille
  w: number            // Largeur en colonnes
  h: number            // Hauteur en lignes
  minW?: number        // Largeur minimum
  minH?: number        // Hauteur minimum
  maxW?: number        // Largeur maximum
  maxH?: number        // Hauteur maximum
  static?: boolean     // Widget non déplaçable
  settings?: WidgetSettings  // Paramètres spécifiques au widget
}

export type DashboardLayout = {
  id: string
  name: string
  widgets: WidgetConfig[]
  columns?: number
  rowHeight?: number
}

// ─── Dashboard payload (GET /api/v1/dashboard) ──────────────────────────────
// Only the fields the widgets read. The list entries keep most fields optional:
// the widgets already fall back on every figure they show, and their tests feed
// partial rows.

export interface DashboardSummary {
  clusters: number
  standalones: number
  nodes: number
  nodesOnline: number
  nodesOffline: number
  vmsRunning: number
  vmsTotal: number
  lxcRunning: number
  lxcTotal: number
  cpuPct: number
  ramPct: number
}

export interface DashboardQuorum {
  quorate: boolean
  votes: number
  expected_votes: number
}

export interface DashboardCluster {
  id: string
  name: string
  isCluster?: boolean
  nodes?: number
  onlineNodes?: number
  quorum?: DashboardQuorum | null
  cephHealth?: string | null
}

export interface DashboardNode {
  name: string
  connId: string
  node: string
  connection?: string
  connectionId?: string
  connName?: string
  status?: string
  cpuPct?: number
  memPct?: number
  uptime?: number
  _cpuCores?: number
  _cpuUsage?: number
  _memUsed?: number
  _memMax?: number
  _storageUsed?: number
  _storageMax?: number
}

/** One entry of `vmList` / `lxcList`. */
export interface DashboardGuest {
  id: string
  vmid: number
  connId: string
  connName?: string
  node?: string
  name?: string
  type?: string
  status?: string
  cpu?: number
  mem?: number
  maxmem?: number
  template?: boolean
}

export interface DashboardGuestCounts {
  vms: { total: number; running: number; stopped: number; templates: number }
  lxc: { total: number; running: number; stopped: number }
}

export interface DashboardResources {
  cpuCores: number
  cpuPct: number
  memUsedFormatted: string
  memMaxFormatted: string
  ramPct: number
  storageUsedFormatted: string
  storageMaxFormatted: string
  storagePct: number
  provCpu: number
  provCpuPct: number
  provMemPct: number
  provMemFormatted: string
  provStoragePct: number
  provDiskFormatted: string
  scope: 'vm' | 'cluster'
}

export interface DashboardCeph {
  available?: boolean
  health?: string
  osdsTotal: number
  osdsUp: number
  osdsIn?: number
  pgsTotal?: number
  bytesTotal?: number
  bytesUsed?: number
  usedPct?: number
  readBps?: number
  writeBps?: number
  healthChecks?: Record<string, { detail?: Array<{ message?: string }> } | null | undefined> | null
  osds?: ReadonlyArray<{ id: number; up: boolean; in: boolean }> | null
}

/** A Ceph cluster card: the global block, or one entry of `cephClusters`. */
export interface DashboardCephCluster extends DashboardCeph {
  connId: string
  name: string
}

export interface DashboardPbsServer {
  id: string
  name: string
  datastores?: number
  totalSize?: number
  totalUsed?: number
  usagePct?: number
  backups24h?: number
  backupsOk?: number
  backupsError?: number
  verifyTotal?: number
  verifyOk?: number
  verifyError?: number
}

export interface DashboardPbsError {
  type?: string
  id?: string
  status?: string
  time?: number
  server?: string
}

export interface DashboardTaskCounts {
  total: number
  ok: number
  error: number
}

export interface DashboardPbs {
  servers: number
  datastores: number
  backups24h: DashboardTaskCounts
  verify24h: DashboardTaskCounts
  serverDetails: DashboardPbsServer[]
  recentErrors: DashboardPbsError[]
}

/** A dashboard alert as the widgets show it: the merged shape plus its message key. */
export interface DashboardAlertItem extends DashboardAlert {
  i18nKey?: string
  i18nParams?: Record<string, string | number>
}

export interface DashboardAlertsSummary {
  crit: number
  warn: number
  info: number
}

/** One row of `topCpu` / `topRam`. */
export interface DashboardTopEntry {
  name: string
  vmid: number
  node?: string
  connId?: string
  type?: string
  status?: string
  value: number
}

export interface DashboardData {
  summary?: DashboardSummary
  clusters?: DashboardCluster[]
  nodes?: DashboardNode[]
  guests?: DashboardGuestCounts
  vmList?: DashboardGuest[]
  lxcList?: DashboardGuest[]
  resources?: DashboardResources
  ceph?: DashboardCeph | null
  cephClusters?: DashboardCephCluster[]
  pbs?: DashboardPbs
  alerts?: DashboardAlertItem[]
  alertsSummary?: DashboardAlertsSummary
  topCpu?: DashboardTopEntry[]
  topRam?: DashboardTopEntry[]
}

/** The connection lists of the payload, as the per-connection filters read them. */
export interface ConnectionSourceData {
  clusters?: ReadonlyArray<{ id: string; name?: string }>
  nodes?: ReadonlyArray<{ connectionId?: string; connId?: string; connection?: string; connName?: string }>
}

// ─── Widget props ────────────────────────────────────────────────────────────

/**
 * The props the grid hands every widget. Each widget reads only some of them,
 * and a widget only ever reads the `settings` of its config.
 */
export interface WidgetComponentProps {
  config?: Pick<WidgetConfig, 'settings'>
  data?: DashboardData | null
  loading?: boolean
  onUpdateSettings?: (patch: WidgetSettings) => void
  timeRange?: string
}

export type Translator = ReturnType<typeof useTranslations>

export type WidgetColors = ReturnType<typeof widgetColors>

/** A widget of the registry, as the picker and the grid read it. */
export interface WidgetDefinition {
  type: string
  name: string
  description: string
  icon: string
  category: string
  defaultSize: { w: number; h: number }
  minSize: { w: number; h: number }
  maxSize?: { w: number; h: number }
  noContainer?: boolean
  isSection?: boolean
  requiresInfraScope?: boolean
  component: ComponentType<WidgetComponentProps>
}

/** One series entry recharts hands a custom tooltip. */
export interface ChartTooltipEntry {
  dataKey?: string | number
  name?: string | number
  value?: number | null
  color?: string
  hide?: boolean
  payload?: { time?: number | string; t?: number | string }
}

/** The props recharts injects into a custom tooltip, plus the theme flag. */
export interface ChartTooltipProps {
  active?: boolean
  payload?: ReadonlyArray<ChartTooltipEntry>
  label?: string | number
  isDark: boolean
}

// Layout par défaut (ROW_HEIGHT=40)
export const DEFAULT_LAYOUT: WidgetConfig[] = [
  // Section: General
  { id: 'sec-1', type: 'section-header', x: 0, y: 0, w: 12, h: 1, settings: { title: 'General' } }, // 'Général' on user install
  { id: 'kpi-1', type: 'kpi-clusters', x: 0, y: 1, w: 1, h: 7 },
  { id: 'kpi-2', type: 'kpi-vms', x: 1, y: 4, w: 1, h: 4 },
  { id: 'kpi-3', type: 'kpi-lxc', x: 1, y: 1, w: 1, h: 3 },
  { id: 'kpi-4', type: 'kpi-alerts', x: 11, y: 1, w: 1, h: 7 },
  { id: 'clusters-g', type: 'clusters-gauges', x: 2, y: 1, w: 4, h: 7 },
  { id: 'resources-1', type: 'resources-gauges', x: 6, y: 1, w: 3, h: 7 },
  { id: 'drs-1', type: 'drs-status', x: 9, y: 1, w: 2, h: 7 },
  // Section: Cluster / Ceph
  { id: 'sec-2', type: 'section-header', x: 0, y: 18, w: 12, h: 1, settings: { title: 'Cluster / Ceph' } },
  { id: 'ceph-1', type: 'ceph-status', x: 0, y: 8, w: 3, h: 10 },
  { id: 'infra-1', type: 'infra-global-chart', x: 3, y: 8, w: 6, h: 10 },
  { id: 'heatmap-1', type: 'vm-heatmap', x: 9, y: 8, w: 3, h: 10 },
]

// Layouts prédéfinis (ROW_HEIGHT=40)
export const PRESET_LAYOUTS: Record<string, DashboardLayout> = {
  default: {
    id: 'default',
    name: 'Default',
    widgets: DEFAULT_LAYOUT,
  },
  compact: {
    id: 'compact',
    name: 'Compact',
    widgets: [
      { id: 'kpi-1', type: 'kpi-clusters', x: 0, y: 0, w: 3, h: 3 },
      { id: 'kpi-2', type: 'kpi-vms', x: 3, y: 0, w: 3, h: 3 },
      { id: 'kpi-3', type: 'kpi-alerts', x: 6, y: 0, w: 3, h: 3 },
      { id: 'kpi-4', type: 'kpi-backups', x: 9, y: 0, w: 3, h: 3 },
      { id: 'resources-1', type: 'resources-gauges', x: 0, y: 3, w: 6, h: 6 },
      { id: 'nodes-1', type: 'nodes-table', x: 6, y: 3, w: 6, h: 6 },
    ],
  },
  storage: {
    id: 'storage',
    name: 'Storage',
    widgets: [
      { id: 'sec-1', type: 'section-header', x: 0, y: 0, w: 12, h: 1, settings: { title: 'Overview' } },
      { id: 'kpi-1', type: 'kpi-clusters', x: 0, y: 1, w: 3, h: 3 },
      { id: 'kpi-3', type: 'kpi-backups', x: 3, y: 1, w: 3, h: 3 },
      { id: 'resources-1', type: 'resources-gauges', x: 6, y: 1, w: 6, h: 6 },
      { id: 'sec-2', type: 'section-header', x: 0, y: 7, w: 12, h: 1, settings: { title: 'Backup & Storage' } },
      { id: 'pbs-1', type: 'pbs-overview', x: 0, y: 8, w: 6, h: 8 },
      { id: 'ceph-1', type: 'ceph-status', x: 6, y: 8, w: 6, h: 8 },
      { id: 'storage-1', type: 'storage-pools', x: 0, y: 16, w: 6, h: 6 },
      { id: 'calendar-1', type: 'backup-calendar', x: 6, y: 16, w: 6, h: 6 },
      { id: 'latency-1', type: 'storage-latency', x: 0, y: 22, w: 6, h: 6 },
    ],
  },
  monitoring: {
    id: 'monitoring',
    name: 'Monitoring',
    widgets: [
      { id: 'sec-1', type: 'section-header', x: 0, y: 0, w: 12, h: 1, settings: { title: 'Alerts & Activity' } },
      { id: 'kpi-4', type: 'kpi-alerts', x: 0, y: 1, w: 3, h: 3 },
      { id: 'kpi-2', type: 'kpi-vms', x: 3, y: 1, w: 3, h: 3 },
      { id: 'kpi-3', type: 'kpi-backups', x: 6, y: 1, w: 3, h: 3 },
      { id: 'kpi-1', type: 'kpi-clusters', x: 9, y: 1, w: 3, h: 3 },
      { id: 'alerts-1', type: 'alerts-list', x: 0, y: 4, w: 6, h: 8 },
      { id: 'activity-1', type: 'activity-feed', x: 6, y: 4, w: 6, h: 8 },
      { id: 'sec-2', type: 'section-header', x: 0, y: 12, w: 12, h: 1, settings: { title: 'Performance' } },
      { id: 'infra-1', type: 'infra-global-chart', x: 0, y: 13, w: 8, h: 8 },
      { id: 'top-1', type: 'top-consumers', x: 8, y: 13, w: 4, h: 8 },
      { id: 'heatmap-1', type: 'vm-heatmap', x: 0, y: 21, w: 12, h: 6 },
    ],
  },
}
