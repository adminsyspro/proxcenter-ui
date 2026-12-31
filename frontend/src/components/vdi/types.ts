// Shapes of the VDI API (roadmap#285) as the screens read them.
import { LOOK_OLD_MS } from '@/lib/vdi/appsPool'
import type { PowerPolicy, Redirections, WatermarkPart } from '@/lib/vdi/poolRules'
import type { VdiLicenceView } from '@/lib/vdi/licence'
import type { ServerInfo } from '@/lib/vdi/windowsGuest'

export type VdiPoolType = 'persistent' | 'apps'

/** The update of a pool to another version of its template: planned, running or stopped by an error. */
export interface VdiPoolUpdate {
  id: string
  state: 'scheduled' | 'running' | 'stopped'
  version: number
  fromVersion: number | null
  startAt: string
  sessions: 'wait' | 'close'
  keepOpen: number
  total: number
  done: number
  /** People signed in to the servers that go next. */
  waitsFor: number
  error: string | null
}

export interface VdiPoolRow extends Partial<Redirections> {
  /** What the portal writes over its sessions; empty: nothing. */
  watermark?: WatermarkPart[]
  id: string
  name: string
  connectionId: string
  vdcId: string | null
  templateVmid: number
  templateNode: string
  namePattern: string
  /** `apps`: shared Windows Servers for published applications, its `maxSize` being how many are asked for. */
  type?: VdiPoolType
  minSize: number
  maxSize: number
  spareCount: number
  maxConcurrentPerNode: number
  targetNode: string | null
  protocols: string[]
  /** CIDR of the networks the desktops live in; empty only in a pool made before RDP. */
  desktopNetworks: string[]
  /** The Active Directory its desktops join; null: an automatic Windows account on each. */
  domainId?: string | null
  enabled: boolean
  /** Of a pool of applications. */
  sessionsPerServer?: number
  licenseServer?: string | null
  /** What becomes of its sessions, in minutes: null is never, 0 at once. The last one is of applications. */
  idleMinutes?: number | null
  signOutMinutes?: number | null
  appsSignOutMinutes?: number | null
  /** Of desktops. */
  powerPolicy?: PowerPolicy
  allowRestart?: boolean
  /** Null for a pool of desktops. `extra`: those above the number asked for, which nobody deletes by itself. */
  servers?: { extra: number; maintenance: number } | null
  lastError: string | null
  update?: VdiPoolUpdate | null
  deletingAt: string | null
  counts: { total: number; ready: number; assigned: number; inUse: number; provisioning: number; prepared: number; error: number; deleting: number }
  /** Desktops whose VM is gone and whose computer cannot leave the domain. */
  stuckComputers?: Array<{ id: string; name: string }>
}

export interface VdiOptions {
  /** `online`: its Proxmox answers. */
  connections: Array<{ id: string; name: string; online?: boolean }>
  vdcs: Array<{ id: string; name: string; connectionId: string; networks: string[]; proposedNetworks: string[] }>
  templates: Array<{ connectionId: string; vdcId: string | null; vmid: number; node: string; name: string; version?: number | null; os?: { type: 'windows' | 'linux' | 'other'; name: string | null } }>
  vdiUsers: Array<{ id: string; email: string; displayName: string | null; realmName: string; realmKind: 'ldap' | 'oidc' }>
  realms: Array<{ id: string; name: string; kind: 'ldap' | 'oidc' }>
  groupsByRealm: Record<string, string[]>
  /** Networks the provider allows the caller's tenant; empty for the provider. */
  allowedNetworks?: string[]
  /** Those a pool of the caller's tenant may join. */
  domains?: Array<{ id: string; name: string }>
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
  /** The account of the domain let into the desktop; null in a pool without a domain. */
  domainAccount?: string | null
  lastSessionEndAt: string | null
  error: string | null
  /** Why the session rules of its pool are not applied to it. */
  ruleError?: string | null
  /** Why it still lets in to Remote Desktop others than the portals. */
  sourcesError?: { code: 'elsewhere' | 'not_written'; address: string | null } | null
  createdAt: string
  /** Where its preparation for RDP is: boot, configure, join, verify, then stop, or role for a server of applications; null outside of it. */
  prepStep?: string | null
  /** Prepared before its first user: only such a desktop opens over RDP. */
  rdpReady?: boolean
  /** Of an application server: how it stood at its last look, when that was, and when its row last changed. Null for a desktop. */
  server?: { maintenance: boolean; /** Its pool is being updated: it is about to be replaced. */ updating?: boolean; seenAt: string | null; changedAt: string; info: ServerInfo | null } | null
}

/** A published application of a pool, as its administrators see it. */
export interface VdiAppRow {
  id: string
  name: string
  path: string
  args: string | null
  enabled: boolean
  /** A data URI. */
  icon: string | null
  /** How many rights name somebody. */
  entitlements: number
  /** How many are ready, how many of these hold it as it is now, and how many were given it and do not have its program. */
  servers: { ready: number; holding: number; missing: number }
}

/** A program in the Start menu of a server. `known`: the pool publishes it already. */
export type VdiProgram = Pick<VdiAppRow, 'name' | 'path' | 'args' | 'icon'> & { identity: string | null; known: boolean }

/** A program with its arguments, as Windows starts it. */
export const commandLine = ({ path, args }: Pick<VdiAppRow, 'path' | 'args'>) => (args ? `${path} ${args}` : path)

/** Somebody signed in to an application server. The account is what Windows said: always shown as text. */
export type VdiServerSession = ServerInfo['sessions'][number]

/** A template being prepared from a VM. */
export interface VdiTemplateBuildRow {
  id: string
  version: number
  /** When it was ready. */
  finishedAt: string | null
  connectionId: string
  vdcId: string | null
  sourceVmid: number
  sourceNode: string
  vmid: number | null
  node: string
  name: string
  /** What the administrator says of it. */
  note: string | null
  /** `windows`, `windows_server` or `linux`; null until it is known, and for the older ones. */
  system: string | null
  step: string
  stepAt: string
  error: string | null
  /** The log of Sysprep, always shown as text, or words of ProxCenter: `buildDetailText`. */
  errorDetail: string | null
  createdAt: string
}

/** A template of the VDI: prepared by ProxCenter, or made by hand and used by a pool. */
export interface VdiTemplateRow {
  key: string
  /** Null: made by hand. It then has no version. */
  templateId: string | null
  /** The last one that is ready, which a new pool clones. */
  version: number | null
  /** Its last preparation. */
  build: VdiTemplateBuildRow | null
  /** The newest first, that being prepared too. `desktops`: how many come from it, servers included. */
  versions: Array<VdiTemplateBuildRow & { presence: 'there' | 'gone' | 'unknown'; /** With the servers. */ desktops: number; servers: number }>
  connectionId: string
  vdcId: string | null
  /** The cluster, or the vDC. */
  location: string
  vmid: number | null
  node: string
  name: string
  note: string | null
  /** As that of a preparation. */
  system: string | null
  /** With its release: `Windows 11`, `Debian 13`. */
  systemName: string | null
  cpu: number | null
  /** Bytes. */
  memory: number | null
  /** `unknown`: its cluster does not answer, or it is not a template yet. */
  presence: 'there' | 'gone' | 'unknown'
  /** The VM it was made from, as the inventory has it now; no name and an unknown power once it is gone. */
  source: { vmid: number; name: string | null; node: string; power: string } | null
  pools: VdiTemplatePool[]
}

export interface VdiTemplatePool {
  id: string
  name: string
  type: VdiPoolType
  enabled: boolean
  total: number
  maxSize: number
  /** Null for a template made by hand. */
  version: number | null
  /** How many are left of another version, and may be replaced. */
  older: number
  /** The number of the template each of its free desktops comes from. */
  free: Array<number | null>
  held: number
  sessions: number
  update: VdiPoolUpdate | null
}

export type VdiTemplateVersion = VdiTemplateRow['versions'][number]

export interface VdiTenantNetworksRow { tenantId: string; name: string; networks: string[]; updatedAt: string | null }

/** An Active Directory as the provider sees it. The password never comes back. */
export interface VdiDomainRow {
  id: string
  name: string
  dnsName: string
  netbiosName: string
  controllers: string[]
  caPem: string | null
  bindUser: string
  hasPassword: boolean
  computersOu: string
  tenants: Array<{ id: string; name: string }>
  state: VdiDomainState
}

/** How a domain did when a desktop or a user last needed it, as the server that answers knows it. */
export type VdiDomainState = {
  /** Controllers that cannot be used while another may do. */
  unusable: string[]
} & (
  | { status: 'unknown' }
  | { status: 'ok'; at: string }
  | { status: 'trouble'; code: 'ad_bind_refused' | 'ad_account_locked' | 'ad_unreachable' | 'ad_certificate'; since: string; at: string }
)

/** What a trial of a domain gave: the steps in order, up to the first that failed. */
export interface VdiDomainReport {
  ok: boolean
  controller: string | null
  steps: Array<{ step: string; ok: boolean; code?: string }>
  names: { dnsName: string; netbiosName: string } | null
  /** A trial computer that may still be in the OU. */
  leftover: string | null
}

/** Errors of a desktop's preparation; a pool whose lastError is one of them is held back. */
export const PREP_ERRORS = [
  'rdp_boot_failed', 'rdp_setup_timeout', 'rdp_not_windows', 'rdp_configure_failed', 'rdp_no_address', 'rdp_not_generalized', 'rdp_verify_failed', 'rdp_stop_timeout',
  'rdp_domain_not_found', 'rdp_domain_join_failed', 'rdp_ad_name_taken', 'rdp_ad_refused', 'rdp_ad_unreachable',
  'rdp_linux_incomplete', 'rdp_apps_needs_server', 'rdp_role_failed', 'rdp_role_timeout',
]
/** The errors that condemn the template: the desktops cloned from it are bad too. */
export const TEMPLATE_ERRORS = ['rdp_not_generalized', 'rdp_not_windows', 'rdp_linux_incomplete', 'rdp_apps_needs_server']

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
  /** Tells a server of applications from a desktop: a session resumed there has no application. */
  poolType?: VdiPoolType
  /** Names of the applications opened, on a server of applications. */
  apps?: string[]
}

export interface VdiPortalRow {
  id: string
  name: string
  publicKey: string
  allowedCidrs: string[]
  /** Where the desktops see it come from; empty: any address may reach them. */
  rdpSources?: string[]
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
  /** Their addresses may find the domain account of a user. */
  emailsVerified: boolean
  userCount: number
  portalCount: number
  /** Provider tenant only: a tenant gets the count alone. */
  portals?: Array<{ id: string; name: string }>
  /** Only in the list of every tenant. */
  tenantName?: string
  createdAt: string
}

/** A desktop user, as far as what shows one knows. Active Directory often has no email: it is empty then. */
interface VdiPerson { email: string; displayName?: string | null; realmKind?: string | null; realmName?: string | null }

/** A desktop user as the admin shows it: `email (OIDC)` or `email (LDAP)`. Without an email the name, with the realm: a name is not unique. */
export function vdiUserLabel(u: VdiPerson): string {
  const who = u.email || u.displayName || '-'
  const label = u.realmKind ? `${who} (${u.realmKind === 'oidc' ? 'OIDC' : 'LDAP'})` : who
  return !u.email && u.realmName ? `${label} · ${u.realmName}` : label
}

/** One-line user as the Desktops tab shows it: `email (OIDC) · realm name`. */
export function vdiUserLine(u: VdiPerson): string {
  return u.email && u.realmName ? `${vdiUserLabel(u)} · ${u.realmName}` : vdiUserLabel(u)
}

/** The line with the name before it, unless the line is already about the name. */
export function vdiUserTitle(u: VdiPerson): string {
  return u.email && u.displayName ? `${u.displayName} · ${vdiUserLine(u)}` : vdiUserLine(u)
}

/** The user of a session, as its rows give it. */
export const sessionUser = (s: VdiSessionRow): VdiPerson => ({ email: s.vdiUserEmail, displayName: s.vdiUserName, realmKind: s.vdiUserRealmKind, realmName: s.vdiUserRealm })

export const SMALL_SELECT_SX = { '& .MuiInputBase-input.MuiSelect-select': { minHeight: '1.4375em', lineHeight: '1.4375em' } } as const

/** A realm as shown in the admin: `name (OIDC)` or `name (LDAP)`. */
export function realmLabel(name: string, kind: string): string {
  return `${name} (${kind === 'oidc' ? 'OIDC' : 'LDAP'})`
}

/** The rows of a table, or why there are none yet. */
export type VdiList<T> = T[] | 'loading' | 'error'

export type VdiRealmList = VdiList<VdiRealmRow>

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

/** What an error is about: the servers of a pool of applications are not called desktops. */
export type VdiMachine = 'desktop' | 'server'
export const machineOf = (pool: { type?: VdiPoolType } | null | undefined): VdiMachine => (pool?.type === 'apps' ? 'server' : 'desktop')

/** A published application has texts of its own too: the shared ones speak of pools. */
export type VdiSubject = VdiMachine | 'app'
const OWN_TEXTS = { desktop: null, server: 'servers', app: 'apps' } as const satisfies Record<VdiSubject, string | null>

/** Where the texts for all are, under `vdi`. */
const SHARED = { errors: 'errors', remedies: 'remedies', reasons: 'sessions.reasons', events: 'sessions.detail.events' } as const

type Translate = { (key: string): string; has: (key: string) => boolean }

/** The text of a code, null without one. A server and an application have their own only where the shared one speaks of something else. */
function codeText(t: Translate, section: 'errors' | 'remedies' | 'reasons' | 'events', code: string, about: VdiSubject): string | null {
  const own = OWN_TEXTS[about]
  const key = [...(own ? [`${own}.${section}.${code}`] : []), `${SHARED[section]}.${code}`].find(k => t.has(k))
  return key ? t(key) : null
}

/** An error whose code this screen knows, null for another one. */
export const vdiKnownError = (t: Translate, code: string, about: VdiSubject = 'desktop') => codeText(t, 'errors', code, about)

/** What to do about an error, null when there is nothing to say. */
export const vdiRemedyText = (t: Translate, code: string, about: VdiSubject = 'desktop') => codeText(t, 'remedies', code, about)

/** A known VDI error code in the user's language; any other one as a general sentence with the code beside it, for support. */
export function vdiErrorText(t: Translate, code: string | null | undefined, about: VdiSubject = 'desktop'): string {
  if (!code) return ''
  return vdiKnownError(t, code, about) ?? `${t('errors.generic')} (${code})`
}

/** What a template needs, by names that need no translation. */
const PIECES = ['gnome-shell', 'gnome-session', 'gnome-remote-desktop', 'openssl', 'dconf', 'python3']
/** How a script says at which step it failed, and why. */
const SCRIPT_FAILURE = /^([a-z_]+): (\w+) 0x[0-9a-f]{8}$/

/** What a template build says beside its error, in the user's language; null for what has no words here, which the audit log keeps. */
export function buildDetailText(t: Translate & { (key: string, values: Record<string, string>): string }, code: string, detail: string): string | null {
  // `initializing` and `starting` go on by themselves, the other states do not.
  const word = /^system_(?!initializing$|starting$)/.test(detail) ? 'system_not_running' : detail.replace('system_initializing', 'system_starting')
  const agent = `templates.agent.${word}`
  if (/^\w+$/.test(detail) && t.has(agent)) return t(agent)

  const interrupted = `templates.interrupted.${detail}`
  if (code === 'build_interrupted' && /^\w+$/.test(detail) && t.has(interrupted)) return t(interrupted)

  const parts = (key: string, words: string[]): string | null => {
    const texts = words.map(w => (PIECES.includes(w) ? w : /^[\w-]+$/.test(w) && t.has(`templates.parts.${w}`) ? t(`templates.parts.${w}`) : null))
    return texts.length > 0 && !texts.includes(null) ? t(`templates.${key}`, { parts: texts.join(', ') }) : null
  }
  const words = detail.split(/[\s,]+/).filter(Boolean)
  if (code === 'build_linux_incomplete') return parts('missing', words)
  // A copy that ran again after it was sealed says what it has by now.
  if (code !== 'build_seal_failed' && code !== 'build_interrupted') return null
  const failure = SCRIPT_FAILURE.exec(detail)
  if (!failure) return parts('left', words)
  const [, step, why] = failure
  if (step === 'processes' && ['TimeoutExpired', 'still_running'].includes(why)) return parts('left', [step])
  return t.has(`templates.reasons.${why}`) ? t(`templates.reasons.${why}`) : parts('notErased', [step])
}

/** What to do about a failed template build; null when there is nothing to say. */
export function buildRemedyText(t: Translate & { (key: string, values: Record<string, string>): string }, { error, errorDetail, system, vmid }: Pick<VdiTemplateBuildRow, 'error' | 'errorDetail' | 'system' | 'vmid'>): string | null {
  // The agent did answer: whether it is installed is not the question.
  const fix = error === 'build_timeout' && errorDetail?.startsWith('system_') ? 'start'
    : (error === 'build_timeout' || error === 'build_sysprep_failed') && errorDetail?.startsWith('agent_') ? 'agent' : null
  const keys = [fix && `templates.fixes.${fix}`, system && `remedies.${error}_${system}`, `remedies.${error}`]
  const key = keys.find((k): k is string => !!k && t.has(k))
  return key ? t(key, { vmid: String(vmid ?? '?') }) : null
}

/** Where the text of a failed trial is, under `vdi`. A refusal is told by the right that is missing at that step, a silence by whether the controller had answered. */
export function domainFailureKey(code: string, step?: string): string {
  if (code === 'ad_refused' && step && ['names', 'ou', 'create', 'delete'].includes(step)) return `domains.failures.${step}_refused`
  if (code === 'ad_unreachable' && step && step !== 'connect') return 'domains.failures.ad_lost'
  return `domains.failures.${code}`
}

/** A code of the directory in the user's language; any other one as the other errors. */
export function domainFailureText(t: { (key: string): string; has: (key: string) => boolean }, code: string | undefined, step?: string): string {
  const key = domainFailureKey(code ?? '', step)
  return t.has(key) ? t(key) : vdiErrorText(t, code)
}

/** A protocol by its name; one that is no longer offered still shows in the history. */
export function protocolText(t: { (key: string): string; has: (key: string) => boolean }, protocol: string): string {
  return t.has(`protocols.${protocol}`) ? t(`protocols.${protocol}`) : protocol.toUpperCase()
}

/** Why a session ended, in the user's language; a reason that is no longer given shows as its code. */
export const closeReasonText = (t: Translate, reason: string, about: VdiMachine) => codeText(t, 'reasons', reason, about) ?? reason

/** What happened during a session, null for an action without a text. */
export const sessionEventText = (t: Translate, action: string, about: VdiMachine) => codeText(t, 'events', action.replace(/^vdi\./, '').replace(/\./g, '_'), about)

export function formatDuration(seconds: number): string {
  const minutes = Math.max(0, Math.round(seconds / 60))
  if (minutes < 60) return `${minutes} min`
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return m ? `${h} h ${m} min` : `${h} h`
}

/** Shown off: the screens show nobody on it, whatever its last look says. */
export const isOff = ({ power }: Pick<VdiDesktopRow, 'power'>) => power === 'stopped'

/**
 * For how many seconds a ready server that is on has not answered, null while it does or when
 * nothing can be said. One that never did counts from the last change of its row: it became
 * ready then, or was put in maintenance or out of it since.
 */
export function silentFor({ power, server }: VdiDesktopRow): number | null {
  if (power !== 'running' || !server) return null
  const ms = Date.now() - new Date(server.seenAt ?? server.changedAt).getTime()
  return ms > LOOK_OLD_MS ? ms / 1000 : null
}

export type VdiLoadTimeframe = 'hour' | 'day' | 'week'
/** Answer of GET /api/v1/vdi/overview/load (see lib/vdi/loadHistory.ts); `time` in seconds. */
export interface VdiLoadHistory { timeframe: VdiLoadTimeframe; points: { time: number; vcpu: number; memBytes: number }[]; desktops: number; missing: number }

/** Answer of GET /api/v1/vdi/overview (see lib/vdi/overview.ts). */
export interface VdiOverviewData {
  desktops: Record<'provisioning' | 'ready' | 'assigned' | 'in_use' | 'deleting' | 'error', number>
  sessions24h: Array<{ hour: string; concurrent: number }>
  peakSessions24h: number
  nodes: Array<{ connectionId: string; node: string; cpuUsed: number; cpuTotal: number; memUsed: number; memTotal: number; desktops: number; running: number; nodeCpuTotal: number | null; nodeMemTotal: number | null }>
  openSessions: number
  /** People of the tenant with an open session. */
  connected?: number
  licence?: VdiLicenceView | null
  vdiUsers: number
  portals: { total: number; online: number } | null
  resources: { cpuUsed: number; cpuTotal: number; memUsed: number; memTotal: number; running: number } | null
  /** The application servers, which are not among the desktops; null without a pool of applications. */
  servers?: { total: number; ready: number; maintenance: number; sessions: number } | null
  pools: Array<{ id: string; name: string; type?: VdiPoolType; templateName: string | null; connectionName: string; byState: Record<'provisioning' | 'ready' | 'assigned' | 'in_use' | 'deleting' | 'error', number>; enabled: boolean; maxSize: number; ready: number; held: number; total: number; lastError: string | null }>
  alerts: Array<{ kind: 'pool_full' | 'desktop_error' | 'pool_error' | 'computers_stuck' | 'portal_never_seen' | 'domain_unreachable' | 'domain_certificate' | 'domain_refused' | 'domain_locked' | 'server_trial_ending' | 'licence_over' | 'licence_ended'; poolId?: string; desktopId?: string; portalId?: string; domainId?: string; name: string; code?: string; count?: number }>
  recentSessions: Array<VdiSessionRow & { durationSeconds: number }>
}
