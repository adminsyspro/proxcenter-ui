// Shapes of the VDI API (roadmap#285) as the screens read them.
export type VdiProtocol = 'novnc' | 'spice' | 'rdp'

/** `vga` and `audio0` of a template's PVE config; null when it could not be read. */
export interface VdiTemplateDisplay { vga: string | null; audio0: string | null }

export interface VdiPoolRow {
  id: string
  name: string
  connectionId: string
  vdcId: string | null
  templateVmid: number
  templateNode: string
  namePattern: string
  minSize: number
  maxSize: number
  spareCount: number
  maxConcurrentPerNode: number
  targetNode: string | null
  protocols: string[]
  /** CIDR of the networks the desktops live in, optional. */
  desktopNetworks: string[]
  enabled: boolean
  lastError: string | null
  deletingAt: string | null
  counts: { total: number; ready: number; assigned: number; inUse: number; provisioning: number; error: number; deleting: number }
}

export interface VdiOptions {
  connections: Array<{ id: string; name: string }>
  vdcs: Array<{ id: string; name: string; connectionId: string; networks: string[] }>
  templates: Array<{ connectionId: string; vdcId: string | null; vmid: number; node: string; name: string; display?: VdiTemplateDisplay | null; os?: { type: 'windows' | 'linux' | 'other'; name: string | null } }>
  vdiUsers: Array<{ id: string; email: string; displayName: string | null; realmName: string; realmKind: 'ldap' | 'oidc' }>
  realms: Array<{ id: string; name: string; kind: 'ldap' | 'oidc' }>
  groupsByRealm: Record<string, string[]>
  /** Networks the provider allows the caller's tenant; empty for the provider. */
  allowedNetworks?: string[]
}

export interface VdiDesktopRow {
  id: string
  poolId: string
  vmid: number
  node: string
  name: string
  state: string
  power: string
  /** Guest figures from the inventory cache: cpu is a fraction (0..1) of maxcpu, memory in bytes; null when unknown. */
  cpu?: number | null
  maxcpu?: number | null
  mem?: number | null
  maxmem?: number | null
  assignedVdiUserId: string | null
  assignedVdiUser: { email: string; name: string | null; realmName?: string | null; realmKind?: 'ldap' | 'oidc' | null } | null
  /** Portal of the desktop's open session, provider tenant only. */
  portalName?: string | null
  lastSessionEndAt: string | null
  error: string | null
  createdAt: string
  /** Where its preparation for RDP is: boot, configure, verify, stop; null outside of it. */
  prepStep?: string | null
  /** Prepared before its first user: only such a desktop opens over RDP. */
  rdpReady?: boolean
}

/** A Windows template being prepared from a VM. */
export interface VdiTemplateBuildRow {
  id: string
  connectionId: string
  vdcId: string | null
  sourceVmid: number
  sourceNode: string
  vmid: number | null
  node: string
  name: string
  step: string
  stepAt: string
  error: string | null
  /** What Windows said: always shown as text. */
  errorDetail: string | null
  createdAt: string
}

export interface VdiTenantNetworksRow { tenantId: string; name: string; networks: string[]; updatedAt: string | null }

/** Errors of a desktop's preparation; a pool whose lastError is one of them is held back. */
export const PREP_ERRORS = [
  'rdp_boot_failed', 'rdp_setup_timeout', 'rdp_not_windows', 'rdp_configure_failed', 'rdp_no_address', 'rdp_not_generalized', 'rdp_verify_failed', 'rdp_stop_timeout',
]
/** The errors that condemn the template: the desktops cloned from it are bad too. */
export const TEMPLATE_ERRORS = ['rdp_not_generalized', 'rdp_not_windows']

export interface VdiEntitlementRow {
  id: string
  vdiUserId: string | null
  vdiUserEmail: string | null
  vdiUserName: string | null
  realmId: string | null
  realmName: string | null
  realmKind: 'ldap' | 'oidc' | null
  groupRef: string | null
  createdAt: string
}

export interface VdiSessionRow {
  id: string
  desktopId: string
  desktopName: string
  vmid: number
  poolId: string
  poolName: string
  vdiUserId: string
  vdiUserEmail: string
  vdiUserName: string | null
  vdiUserRealm?: string | null
  vdiUserRealmKind?: 'ldap' | 'oidc' | null
  portalId?: string | null
  portalName?: string | null
  protocol: string
  clientIp: string | null
  startedAt: string
  endedAt: string | null
  closeReason: string | null
}

export interface VdiPortalRow {
  id: string
  name: string
  publicKey: string
  allowedCidrs: string[]
  enabled: boolean
  lastSeenAt: string | null
  lastVersion: string | null
  loginMessage: string | null
  supportText: string | null
  supportUrl: string | null
  createdAt: string
  /** Realms the portal may speak for. */
  realms: Array<{ id: string; name: string }>
}

export interface VdiBrokerState {
  fingerprint: string
  port: number | null
  listener: 'active' | 'inactive' | 'disabled'
  lastConfigAt: string | null
}

export interface VdiRealmRow {
  id: string
  tenantId: string
  kind: 'ldap' | 'oidc'
  name: string
  enabled: boolean
  userCount: number
  portalCount: number
  /** Provider tenant only: a tenant gets the count alone. */
  portals?: Array<{ id: string; name: string }>
  /** Only in the list of every tenant. */
  tenantName?: string
  createdAt: string
}

/** A desktop user as the admin shows it: `email (OIDC)` or `email (LDAP)`. */
export function vdiUserLabel(u: { email: string; realmKind?: string | null }): string {
  return u.realmKind ? `${u.email} (${u.realmKind === 'oidc' ? 'OIDC' : 'LDAP'})` : u.email
}

/** One-line user as the Desktops tab shows it: `email (OIDC) · realm name`. */
export function vdiUserLine(u: { email: string; realmKind?: string | null; realmName?: string | null }): string {
  return u.realmName ? `${vdiUserLabel(u)} · ${u.realmName}` : vdiUserLabel(u)
}

/** What the template's display and sound say about a SPICE pool: a warning (blocking the console quality) and infos. */
export function spiceAdvice(display: VdiTemplateDisplay | null | undefined): { notQxl: boolean; noSound: boolean; videoMemory: boolean } {
  if (!display) return { notQxl: false, noSound: false, videoMemory: false }
  const tokens = (display.vga ?? '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean)
  // PVE writes `qxl,memory=64` or `type=qxl,memory=64`; no type at all is the default (std) display.
  const type = tokens.find(x => x.startsWith('type='))?.slice(5) ?? tokens.find(x => !x.includes('=')) ?? ''
  const qxl = type.startsWith('qxl')
  const memory = Number(tokens.find(x => x.startsWith('memory='))?.slice(7))
  return {
    notQxl: !qxl,
    noSound: !display.audio0,
    videoMemory: qxl && !(memory >= 64),
  }
}

export const SMALL_SELECT_SX = { '& .MuiInputBase-input.MuiSelect-select': { minHeight: '1.4375em', lineHeight: '1.4375em' } } as const

/** A realm as shown in the admin: `name (OIDC)` or `name (LDAP)`. */
export function realmLabel(name: string, kind: string): string {
  return `${name} (${kind === 'oidc' ? 'OIDC' : 'LDAP'})`
}

/** The realms of every tenant, or why there is no list yet. */
export type VdiRealmList = VdiRealmRow[] | 'loading' | 'error'

/**
 * Each realm by its name, with its tenant when another one has the same name.
 * The realms attached to the portals count too: the list may not have them,
 * and then only their id tells them apart.
 */
export function realmLabels(realms: VdiRealmRow[], attached: Array<{ id: string; name: string }>): Map<string, string> {
  const byId = new Map<string, { name: string; tenantName?: string }>([...attached, ...realms].map(r => [r.id, r]))
  const uses = new Map<string, number>()
  for (const { name } of byId.values()) uses.set(name, (uses.get(name) ?? 0) + 1)
  return new Map([...byId].map(([id, r]) => [id, uses.get(r.name)! > 1 ? `${r.name} · ${r.tenantName ?? id}` : r.name]))
}

/** A known VDI error code in the user's language, anything else (a PVE message) as is. */
export function vdiErrorText(t: { (key: string): string; has: (key: string) => boolean }, code: string | null | undefined): string {
  if (!code) return ''
  // A code this screen does not know is never shown alone: a sentence, and the code for support.
  return t.has(`errors.${code}`) ? t(`errors.${code}`) : `${t('errors.generic')} (${code})`
}

/** A protocol by its name; one that is no longer offered still shows in the history. */
export function protocolText(t: { (key: string): string; has: (key: string) => boolean }, protocol: string): string {
  return t.has(`protocols.${protocol}`) ? t(`protocols.${protocol}`) : protocol.toUpperCase()
}

/** Why a session ended, in the user's language; a reason that is no longer given shows as its code. */
export function closeReasonText(t: { (key: string): string; has: (key: string) => boolean }, reason: string): string {
  return t.has(`sessions.reasons.${reason}`) ? t(`sessions.reasons.${reason}`) : reason
}

export function formatDuration(seconds: number): string {
  const minutes = Math.max(0, Math.round(seconds / 60))
  if (minutes < 60) return `${minutes} min`
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return m ? `${h} h ${m} min` : `${h} h`
}

export type VdiLoadTimeframe = 'hour' | 'day' | 'week'
/** Answer of GET /api/v1/vdi/overview/load (see lib/vdi/loadHistory.ts); `time` in seconds. */
export interface VdiLoadHistory { timeframe: VdiLoadTimeframe; points: { time: number; vcpu: number; memBytes: number }[]; desktops: number; missing: number }

/** Answer of GET /api/v1/vdi/overview (see lib/vdi/overview.ts). */
export interface VdiOverviewData {
  desktops: Record<'provisioning' | 'ready' | 'assigned' | 'in_use' | 'deleting' | 'error', number>
  sessions24h: Array<{ hour: string; concurrent: number }>
  peakSessions24h: number
  usersByKind: { ldap: number; oidc: number }
  nodes: Array<{ connectionId: string; node: string; cpuUsed: number; cpuTotal: number; memUsed: number; memTotal: number; desktops: number; running: number; nodeCpuTotal: number | null; nodeMemTotal: number | null }>
  openSessions: number
  vdiUsers: number
  portals: { total: number; online: number } | null
  resources: { cpuUsed: number; cpuTotal: number; memUsed: number; memTotal: number; running: number } | null
  pools: Array<{ id: string; name: string; templateName: string | null; connectionName: string; byState: Record<'provisioning' | 'ready' | 'assigned' | 'in_use' | 'deleting' | 'error', number>; enabled: boolean; maxSize: number; ready: number; held: number; total: number; lastError: string | null }>
  alerts: Array<{ kind: 'pool_full' | 'desktop_error' | 'pool_error' | 'portal_never_seen'; poolId?: string; desktopId?: string; portalId?: string; name: string; code?: string }>
  recentSessions: Array<VdiSessionRow & { durationSeconds: number }>
}
