import { sumMigrationStats } from '@/lib/migration/migration-stats'
import { QEMU_NIC_MODELS } from '@/lib/rbac/nicPermissions'
import { parseMemoryProperty } from '@/lib/proxmox/memoryProperty'
import type { RrdRangeMeta, RrdWindow } from '@/lib/metrics/rrdRange'
import { RRD_BATCH_MAX_PATHS } from '@/lib/metrics/rrdBatchLimit'

import type { InventorySelection, DetailsPayload, SeriesPoint, RrdTimeframe, Status } from './types'
import { parseCpuLimit } from './cpuLimit'
import { splitSecureBlock } from '@/lib/secureNotes/block'

/* ------------------------------------------------------------------ */
/* Tag colors (stable "random")                                       */
/* ------------------------------------------------------------------ */

export const TAG_PALETTE = [
  '#e57000',
  '#2e7d32',
  '#1565c0',
  '#6a1b9a',
  '#00838f',
  '#c62828',
  '#ad1457',
  '#4e342e',
  '#455a64',
  '#7a7a00',
]

/* ------------------------------------------------------------------ */
/* Hotplug                                                            */
/* ------------------------------------------------------------------ */

/**
 * Les périphériques que PVE sait brancher à chaud, dans l'ordre de sa propre
 * liste `hotplug`. Icônes reprises du vocabulaire du produit (le disque et le
 * réseau sont celles des sections Matériel), définies ici pour que le tableau
 * des Options et son dialogue d'édition ne puissent pas diverger.
 */
export const HOTPLUG_DEVICES = [
  { key: 'disk', label: 'Disk', icon: 'ri-hard-drive-2-line' },
  { key: 'network', label: 'Network', icon: 'ri-global-line' },
  { key: 'usb', label: 'USB', icon: 'ri-usb-line' },
  { key: 'memory', label: 'Memory', icon: 'ri-ram-line' },
  { key: 'cpu', label: 'CPU', icon: 'ri-cpu-line' },
] as const

export type HotplugDevice = (typeof HOTPLUG_DEVICES)[number]

/** Retrouve un périphérique de hotplug par sa clé PVE, insensible à la casse. */
export function hotplugDevice(key: string): HotplugDevice | undefined {
  const wanted = key.trim().toLowerCase()

  return HOTPLUG_DEVICES.find(device => device.key === wanted)
}

/**
 * Toggles of a container's `features` property string
 * (`nesting=1,keyctl=1,fuse=1,mknod=1,mount=nfs;cifs`), the same set the
 * Features dialog of the PVE UI offers. Shared by the Options table and its
 * editor so the two cannot drift (#566).
 */
export const LXC_FEATURES = [
  { key: 'nesting', labelKey: 'inventory.lxcFeatures.nesting', icon: 'ri-stack-line' },
  { key: 'keyctl', labelKey: 'inventory.lxcFeatures.keyctl', icon: 'ri-key-2-line' },
  { key: 'fuse', labelKey: 'inventory.lxcFeatures.fuse', icon: 'ri-folder-transfer-line' },
  { key: 'mknod', labelKey: 'inventory.lxcFeatures.mknod', icon: 'ri-usb-line' },
  { key: 'nfs', labelKey: 'inventory.lxcFeatures.nfs', icon: 'ri-server-line' },
  { key: 'cifs', labelKey: 'inventory.lxcFeatures.cifs', icon: 'ri-windows-line' },
] as const

export type LxcFeatureKey = (typeof LXC_FEATURES)[number]['key']

const LXC_BOOLEAN_FEATURES: readonly LxcFeatureKey[] = ['nesting', 'keyctl', 'fuse', 'mknod']
const LXC_MOUNT_FEATURES: readonly LxcFeatureKey[] = ['nfs', 'cifs']

export type LxcFeatures = {
  enabled: LxcFeatureKey[]
  /** Mount fstypes other than nfs/cifs, kept verbatim. */
  otherMounts: string[]
  /** Segments this editor does not know (force_rw_sys=1, …), kept verbatim. */
  extra: string[]
}

/** Parses a PVE `features` string. A boolean feature set to 0 is PVE's default, so it is simply dropped. */
export function parseLxcFeatures(raw: string | undefined | null): LxcFeatures {
  const enabled: LxcFeatureKey[] = []
  const otherMounts: string[] = []
  const extra: string[] = []

  for (const segment of String(raw ?? '').split(',').map(s => s.trim()).filter(Boolean)) {
    const eq = segment.indexOf('=')
    const key = (eq === -1 ? segment : segment.slice(0, eq)).toLowerCase()
    const value = eq === -1 ? '1' : segment.slice(eq + 1).trim()

    if (key === 'mount') {
      for (const fstype of value.split(';').map(s => s.trim().toLowerCase()).filter(Boolean)) {
        if (fstype === 'nfs' || fstype === 'cifs') enabled.push(fstype)
        else otherMounts.push(fstype)
      }
    } else if ((LXC_BOOLEAN_FEATURES as readonly string[]).includes(key)) {
      if (value === '1') enabled.push(key as LxcFeatureKey)
    } else {
      extra.push(segment)
    }
  }

  return { enabled, otherMounts, extra }
}

/** Serialises back to the PVE property string; an empty result means "no features" and must be sent as `delete=features`. */
export function buildLxcFeatures(features: LxcFeatures): string {
  const segments = LXC_BOOLEAN_FEATURES.filter(key => features.enabled.includes(key)).map(key => `${key}=1`)
  const mounts = [...LXC_MOUNT_FEATURES.filter(key => features.enabled.includes(key)), ...features.otherMounts]

  if (mounts.length > 0) segments.push(`mount=${mounts.join(';')}`)

  return [...segments, ...features.extra].join(',')
}

/**
 * Whether ProxCenter can flip a container feature. PVE's
 * check_ct_modify_config_perm lets only the root@pam account change features,
 * except `nesting` on an unprivileged container (VM.Allocate suffices). An API
 * token id (`root@pam!name`) never equals `root@pam`, and ProxCenter only ever
 * authenticates with tokens, so the other toggles are shown but locked.
 */
export function canEditLxcFeature(key: LxcFeatureKey, unprivileged: boolean): boolean {
  return unprivileged && key === 'nesting'
}

/**
 * PVE errors reach the UI as `PVE <status> <path>: <raw body>`, the body being
 * PVE's JSON envelope (`{"data":null,"message":"Permission check failed …\n"}`).
 * Surface the message alone when the body parses, followed by the per-field
 * reasons of a parameter check (`"errors":{"schedule":"invalid format …"}`);
 * keep the text otherwise.
 */
export function humanizePveError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const match = /^PVE \d{3} \S+: ([\s\S]*)$/.exec(message.trim())

  if (!match) return message
  try {
    const body = JSON.parse(match[1])
    const inner = typeof body?.message === 'string' ? body.message.trim() : ''
    const fields = body?.errors && typeof body.errors === 'object'
      ? Object.entries(body.errors).map(([field, reason]) => `${field}: ${String(reason).trim()}`)
      : []

    if (!inner) return message

    return fields.length > 0 ? `${inner} ${fields.join('; ')}` : inner
  } catch {
    return message
  }
}

/**
 * Hardware-tab label of a usbN / hostpciN entry. A device attached through a
 * datacenter resource mapping (#852) shows the mapping name, a raw one its
 * hardware address, SPICE redirection stays SPICE.
 */
export function passthroughLabel(kind: 'USB' | 'PCI', value: string): string {
  const mapping = /(?:^|,)mapping=([^,]+)/.exec(value)?.[1]

  if (mapping) return `${kind} (mapping: ${mapping})`

  if (kind === 'USB') {
    if (value.includes('spice')) return 'USB (SPICE)'
    const host = /host=([^,]+)/.exec(value)?.[1]

    return host ? `USB (${host})` : 'USB'
  }

  const device = /^([^,]+)/.exec(value)?.[1]

  return device ? `PCI (${device})` : 'PCI'
}

/**
 * Body of the option-dialog PUT. PVE refuses an empty `features` value:
 * clearing every toggle of a container is expressed by deleting the key,
 * as the PVE UI does (#566).
 */
export function optionSaveBody(key: string, value: unknown, initial?: unknown): Record<string, unknown> {
  // The list the dialog opened on goes along, so the route applies the edit to
  // the tags the guest has now (#1630).
  if (key === 'tags') return { tags: value ?? '', baseTags: initial ?? '' }

  // An emptied value clears the key: PVE then falls back to its default.
  if ((key === 'features' || key === 'vmstatestorage') && !value) return { delete: key }

  return { [key]: value }
}

/**
 * Name row of the Options tab. A container has no `name` in PVE: its display
 * name is `hostname`, the only key the config route accepts for LXC (#566).
 */
export function guestNameOptionEdit(vmType: 'qemu' | 'lxc' | undefined, name: string | undefined, t: (key: string) => string) {
  return vmType === 'lxc'
    ? { key: 'hostname', label: t('inventory.createLxc.hostname'), value: name || '', type: 'text' as const }
    : { key: 'name', label: t('common.name'), value: name || '', type: 'text' as const }
}

/** A memory size in MB as the Memory card header shows it: MB under 1 GB (a 128 MB container used to read « 0 GB »). */
export function memoryChipLabel(mb: number): string {
  if (!Number.isFinite(mb) || mb <= 0) return '0 MB'
  return mb < 1024 ? `${Math.round(mb)} MB` : `${Math.round((mb / 1024) * 10) / 10} GB`
}

/** Flips one toggle of a `features` string, leaving everything else untouched. */
export function toggleLxcFeature(raw: string | undefined | null, key: LxcFeatureKey): string {
  const features = parseLxcFeatures(raw)

  features.enabled = features.enabled.includes(key)
    ? features.enabled.filter(k => k !== key)
    : [...features.enabled, key]

  return buildLxcFeatures(features)
}

export function hashStringToInt(str: string) {
  let h = 0

  for (let i = 0; i < str.length; i++) h = Math.trunc(h * 31 + str.codePointAt(i)!)

return Math.abs(h)
}

export function tagColor(tag: string) {
  const idx = hashStringToInt(tag.toLowerCase()) % TAG_PALETTE.length


return TAG_PALETTE[idx]
}

/* ------------------------------------------------------------------ */
/* Tag sanitization (Proxmox pve-tag format)                          */
/* ------------------------------------------------------------------ */

/**
 * Normalize a user-typed tag to Proxmox's `pve-tag` format.
 *
 * Proxmox accepts tags matching `[A-Za-z0-9_][A-Za-z0-9_+.-]*`, so we keep
 * '.' and '+' (alongside '-' and '_'). That lets users store values such as
 * IP addresses (e.g. "192.168.1.50") as tags, matching what PDM allows.
 * We lowercase because PVE's default tag-style is case-insensitive;
 * `keepCase` is for a datacenter whose tag-style is case-sensitive.
 */
export function sanitizeTag(raw: string, keepCase = false): string {
  const cleaned = (keepCase ? raw : raw.toLowerCase())
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^A-Za-z0-9_+.-]/g, '')
    .replace(/-{2,}/g, '-')

  // Trim leading/trailing '.' and '-' so the tag starts/ends on an
  // alphanumeric/'_' character (Proxmox requires the first char to be one).
  // Done without a regex: an anchored quantified class like /[-.]+$/ trips
  // Sonar's ReDoS hotspot (S5852), and this is simpler anyway.
  const isEdge = (c: string) => c === '-' || c === '.'
  let start = 0
  let end = cleaned.length

  while (start < end && isEdge(cleaned[start])) start++
  while (end > start && isEdge(cleaned[end - 1])) end--

  return cleaned.slice(start, end)
}

/**
 * Filter applied to each keystroke in a tag input. Looser than sanitizeTag:
 * it keeps whitespace (hyphenated only on save) but rejects characters that
 * are not valid in a Proxmox tag.
 */
export function filterTagInput(raw: string, keepCase = false): string {
  return (keepCase ? raw : raw.toLowerCase()).replace(/[^A-Za-z0-9_+.\s-]/g, '')
}

/* ------------------------------------------------------------------ */
/* VM power actions                                                    */
/* ------------------------------------------------------------------ */

/**
 * Resolve the PVE `status/<action>` verb for a UI power action, given the
 * guest's current status.
 *
 * A *paused* guest (suspend-to-RAM, `qm suspend`) must be **resumed**, not
 * started: `status/start` on a paused VM is rejected by Proxmox with
 * "VM is already running". The UI "pause" verb also maps to PVE `suspend`.
 */
export function resolveVmPowerAction(uiAction: string, status?: string): string {
  if (uiAction === 'start' && status === 'paused') return 'resume'
  if (uiAction === 'pause') return 'suspend'

  return uiAction
}

/**
 * Opacity for a guest's tree icon, dimmed by power state. Running guests stay
 * bright and stopped ones fade out, so on/off is legible from brightness alone
 * and does not depend on the red/green status dot (accessibility, PDM-style).
 */
export function vmIconOpacity(status?: string, template?: boolean): number {
  if (template) return 0.5
  if (status === 'running') return 0.9
  if (status === 'paused') return 0.55

  return 0.3 // stopped / unknown
}

/* ------------------------------------------------------------------ */
/* Helpers JSON / Array                                               */
/* ------------------------------------------------------------------ */

export function safeJson<T>(input: any): T {
  let cur = input

  while (cur && typeof cur === 'object' && 'data' in cur) cur = (cur as any).data

return cur as T
}

export function asArray<T>(input: any): T[] {
  if (Array.isArray(input)) return input

  if (input && typeof input === 'object') {
    if (Array.isArray((input as any).items)) return (input as any).items
    if (Array.isArray((input as any).guests)) return (input as any).guests
  }


return []
}

export function parseTags(tags?: string): string[] {
  if (!tags) return []

return String(tags)
    .split(/[;,]+/)
    .map(s => s.trim())
    .filter(Boolean)
}

/* ------------------------------------------------------------------ */
/* Utils                                                              */
/* ------------------------------------------------------------------ */

export function pct(used: number, max: number) {
  if (!max || max <= 0) return 0

return Math.round((used / max) * 100)
}

export function cpuPct(v: any) {
  const n = Number(v ?? 0)

  if (!Number.isFinite(n)) return 0

return Math.round(n * 100)
}

const osTypeLabels: Record<string, string> = {
  l26: 'Linux 6.x - 2.6 Kernel',
  l24: 'Linux 2.4 Kernel',
  win11: 'Windows 11/2022/2025',
  win10: 'Windows 10/2016/2019',
  win8: 'Windows 8.x/2012/2012r2',
  win7: 'Windows 7/2008r2',
  wvista: 'Windows Vista/2008',
  w2k8: 'Windows Vista/2008',
  w2k3: 'Windows XP/2003',
  wxp: 'Windows XP/2003',
  w2k: 'Windows 2000',
  solaris: 'Solaris Kernel',
  other: 'Other',
}

export function formatOsType(code: string | undefined): string {
  if (!code) return 'Other'
  return osTypeLabels[code] || code
}

/* ------------------------------------------------------------------ */
/* QEMU machine type                                                   */
/* ------------------------------------------------------------------ */

/**
 * PVE stores `machine` as a property string whose default key is the machine
 * type: `[type=]<machine type>[,viommu=…][,aw-bits=…][,enable-s3=…][,enable-s4=…]`.
 * The type must match qemu-server's regex, which knows `pc`, `q35`, `virt` and
 * their pinned variants (`pc-i440fx-9.2+pve1`, `pc-q35-8.1`) — but never the
 * marketing name `i440fx`. The i440fx machine is spelled `pc`; sending
 * `machine=i440fx` is what PVE rejected in issue #657.
 */
export type MachineFamily = 'pc' | 'q35' | 'other'

export function parseMachineType(raw: string | undefined | null): {
  family: MachineFamily
  type: string
  extras: string[]
} {
  const parts = String(raw ?? '').split(',').map(p => p.trim()).filter(Boolean)
  const typePart = parts.find(p => !p.includes('=') || p.startsWith('type='))
  const type = (typePart ?? '').replace(/^type=/, '')
  const extras = parts.filter(p => p !== typePart)

  // pc-q35-* also starts with "pc-", so q35 has to be tested first.
  let family: MachineFamily = 'other'
  if (/^(q35|pc-q35)(-|$)/.test(type)) family = 'q35'
  else if (type === '' || /^(pc|pc-i440fx)(-|$)/.test(type)) family = 'pc'

  return { family, type, extras }
}

/**
 * Rebuild the `machine` value for the family the user picked, keeping every
 * property-string key we do not own (viommu, enable-s3/s4…) and the pinned
 * version when the family is unchanged. Version pins are family-specific, so
 * switching families has to fall back to the bare family name.
 */
export function buildMachineType(raw: string | undefined | null, family: 'pc' | 'q35'): string {
  const current = parseMachineType(raw)
  const type = current.family === family && current.type ? current.type : family

  return [type, ...current.extras].join(',')
}

/** Human-readable machine type for the read-only Hardware row. */
export function formatMachineType(raw: string | undefined | null): string {
  const { type, extras } = parseMachineType(raw)
  const base = type || 'pc'

  return [base === 'pc' ? 'pc (i440fx)' : base, ...extras].join(', ')
}

/**
 * Everything the Hardware "Machine type" row needs. Option values are the exact
 * strings PUT back to PVE, and every label states what that option will write.
 */
export function machineTypeRow(raw: string | undefined | null): {
  value: string
  editValue: string
  options: { value: string; label: string }[]
} {
  const current = String(raw ?? '')
  const { family } = parseMachineType(current)
  const options = (['pc', 'q35'] as const).map(f => {
    const value = buildMachineType(current, f)

    return { value, label: formatMachineType(value) }
  })

  // An unrecognised family (arm64 `virt`…) keeps its own entry so the Select
  // shows the truth instead of going blank.
  if (family === 'other') options.push({ value: current, label: formatMachineType(current) })

  return {
    value: formatMachineType(current),
    editValue: family === 'other' ? current : buildMachineType(current, family),
    options,
  }
}

/* ------------------------------------------------------------------ */
/* USB tablet (issue #1157)                                           */
/* ------------------------------------------------------------------ */

/**
 * Whether QEMU really gets the USB tablet device. An explicit `tablet` key
 * wins; without it PVE defaults to on, except for a SPICE display (qxl,
 * qxl2-4) or a serial terminal, where it drops the device on purpose
 * (qemu-server QemuServer.pm config_to_command). Reading only `tablet`
 * showed "Enabled" on qxl guests whose noVNC console then drew two cursors.
 */
export function isTabletEnabled(tablet: unknown, vga: string | undefined | null): boolean {
  if (tablet !== undefined && tablet !== null && tablet !== '') {
    return !(tablet === 0 || tablet === false || tablet === '0')
  }

  const parts = String(vga ?? '').split(',').map(p => p.trim())
  const type = (parts.find(p => !p.includes('=') || p.startsWith('type=')) ?? '').replace(/^type=/, '')

  return !/^(qxl[234]?|serial\d+)$/.test(type)
}

/* ------------------------------------------------------------------ */
/* Disk image format (issue #735)                                     */
/* ------------------------------------------------------------------ */

/** Image formats PVE spells out in the volume name suffix. */
const DISK_FORMAT_SUFFIXES = new Set(['raw', 'qcow2', 'vmdk', 'subvol'])

/**
 * Real image format of a drive entry (`scsi0: FC-LAB01:vm-500-disk-0.qcow2,size=10G`).
 *
 * PVE hardly ever writes the optional `format=` drive property: the format is
 * carried by the volume name suffix and the storage layer reads it back from
 * there. Falling back to `raw` whenever `format=` is missing therefore
 * mislabelled every qcow2 and vmdk disk (issue #735, reported on a PVE 9 LVM
 * storage whose volumes are qcow2 for volume-chain snapshots). Volumes with no
 * suffix (LVM, RBD, ZFS zvol) genuinely are raw.
 */
export function parseDiskFormat(diskStr: string | undefined | null): string {
  const value = String(diskStr ?? '')
  const explicit = /(?:^|,)format=(\w+)/.exec(value)

  if (explicit) return explicit[1]

  // Storage IDs accept dots, so only the volume name (everything after the
  // first colon) may be searched for a suffix.
  const volid = value.split(',')[0]
  const colon = volid.indexOf(':')
  const volume = colon === -1 ? '' : volid.slice(colon + 1)
  const suffix = volume.includes('.') ? volume.split('.').pop()!.toLowerCase() : ''

  if (DISK_FORMAT_SUFFIXES.has(suffix)) return suffix

  // A container subvolume carries no suffix on ZFS (`local-zfs:subvol-100-disk-0`).
  if (/(^|\/)subvol-/.test(volume)) return 'subvol'

  return 'raw'
}

export function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const u = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  let v = bytes

  while (v >= 1024 && i < u.length - 1) {
    v /= 1024
    i++
  }

  return `${v.toFixed(i === 0 ? 0 : 1)} ${u[i]}`
}

export function formatBps(bps: number) {
  if (!Number.isFinite(bps) || bps <= 0) return '0 B/s'
  const u = ['B/s', 'KB/s', 'MB/s', 'GB/s']
  let i = 0
  let v = bps

  while (v >= 1024 && i < u.length - 1) {
    v /= 1024
    i++
  }


return `${v.toFixed(i === 0 ? 0 : 1)} ${u[i]}`
}

export function formatTime(tsMs: number) {
  const d = new Date(tsMs)


return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

/**
 * X-axis tick label for RRD charts. Shows time alone for short timeframes,
 * but switches to a date once the window spans more than a day so the user
 * can tell which day a point belongs to (hour/day -> HH:MM, week/month ->
 * DD/MM, year -> short month).
 */
export function formatRrdTick(tsMs: number, tf: RrdTimeframe) {
  const d = new Date(tsMs)

  switch (tf) {
    case 'week':
    case 'month':
      return d.toLocaleDateString([], { day: '2-digit', month: '2-digit' })
    case 'year':
      return d.toLocaleDateString([], { month: 'short' })
    default:
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  }
}

/**
 * Tooltip timestamp for RRD charts. Adds the date alongside the time for
 * timeframes wider than a day, mirroring the storage-panel tooltip.
 */
export function formatRrdTooltipTs(tsMs: number, tf: RrdTimeframe) {
  const d = new Date(tsMs)

  if (tf === 'hour' || tf === 'day') return d.toLocaleTimeString()


return `${d.toLocaleDateString([], { day: '2-digit', month: '2-digit' })} ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
}

/**
 * Derives a representative timeframe from a series' time span, for charts that
 * render shared components without a timeframe selector in scope. Maps the
 * span onto the three axis modes used by formatRrdTick/formatRrdTooltipTs:
 * intraday -> time, up-to-weeks -> date, long range -> month.
 */
export function rrdTimeframeFromSeries(data: SeriesPoint[] | undefined): RrdTimeframe {
  if (!data || data.length < 2) return 'hour'
  const first = Number(data[0]?.t)
  const last = Number(data[data.length - 1]?.t)
  if (!Number.isFinite(first) || !Number.isFinite(last)) return 'hour'
  const spanDays = (last - first) / 86_400_000
  if (spanDays > 60) return 'year'
  if (spanDays > 2) return 'week'


return 'hour'
}

export function formatUptime(seconds: number): string {
  if (!seconds || seconds <= 0) return '—'
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const secs = Math.floor(seconds % 60)

  if (days > 0) {
    return `${days} days ${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  }


return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

/**
 * Lightweight Markdown-to-HTML converter.
 * Existing HTML tags (e.g. <img>, <a> from Proxmox) pass through untouched.
 * IMPORTANT: the output MUST go through sanitizeNoteHtml (lib/html/sanitizeNotes) at every call site.
 */
export function parseMarkdown(md: string): string {
  if (!md) return ''

  // Collect protected blocks (HTML tags, code blocks) so inline markdown
  // transforms (bold, italic…) cannot touch URLs or code content.
  const shields: string[] = []
  const shield = (s: string) => { shields.push(s); return `\uFFFF${shields.length - 1}\uFFFF` }

  // 1. Protect fenced code blocks
  const fenceParts = md.split('```')
  let html = fenceParts.map((part, i) => {
    if (i % 2 === 0) return part
    if (i === fenceParts.length - 1) return '```' + part
    const code = part.replace(/^\w*\n?/, '')
    const escaped = code.replaceAll("&", '&amp;').replaceAll("<", '&lt;').replaceAll(">", '&gt;')
    return shield(`<pre><code>${escaped}</code></pre>`)
  }).join('')

  // 2. Protect existing HTML tags (e.g. <img src='…'/>, <a href='…'>…</a>)
  html = html.replaceAll(/<[a-z/][^>]*>/gi, tag => shield(tag))

  // 3. Parse tables before inline transforms so | pipes aren't mangled
  html = html.replace(
    /^(\|.+\|)\r?\n(\|[\s:|-]+\|)\r?\n((?:\|.+\|\r?\n?)+)/gm,
    (_, headerRow: string, _separatorRow: string, bodyRows: string) => {
      const parseRow = (row: string) =>
        row.trim().replaceAll(/^\||\|$/g, '').split('|').map(c => c.trim())

      const headers = parseRow(headerRow)
      const thCells = headers.map(h => `<th>${h}</th>`).join('')

      const rows = bodyRows.trim().split('\n')
      const tbodyRows = rows.map(row => {
        const cells = parseRow(row)
        return `<tr>${cells.map(c => `<td>${c}</td>`).join('')}</tr>`
      }).join('')

      return `<table><thead><tr>${thCells}</tr></thead><tbody>${tbodyRows}</tbody></table>`
    }
  )

  // 4. Inline & block transforms (safe: HTML tags are shielded)
  html = html
    .replaceAll(/`([^`]+)`/g, '<code>$1</code>')
    .replaceAll(/^### (.*)$/gm, '<h3>$1</h3>')
    .replaceAll(/^## (.*)$/gm, '<h2>$1</h2>')
    .replaceAll(/^# (.*)$/gm, '<h1>$1</h1>')
    .replaceAll(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replaceAll(/__([^_]+)__/g, '<strong>$1</strong>')
    .replaceAll(/\*([^*]+)\*/g, '<em>$1</em>')
    .replaceAll(/_([^_]+)_/g, '<em>$1</em>')
    .replaceAll(/\[([^[\]]+)\]\(([^)]+)\)/g, (_, text, url) => {
      if (/^https?:\/\//i.test(url)) return `<a href="${url}" target="_blank" rel="noopener">${text}</a>`
      return text
    })
    .replaceAll(/!\[([^\]]*)\]\(([^)]+)\)/g, (_, alt, url) => {
      if (/^https?:\/\//i.test(url)) return `<img src="${url}" alt="${alt}" style="max-width: 100%;" />`
      return alt
    })
    .replaceAll(/^---$/gm, '<hr />')
    .replaceAll(/^\*\*\*$/gm, '<hr />')
    .replaceAll(/^> (.*)$/gm, '<blockquote>$1</blockquote>')
    .replaceAll(/^[\*\-] (.*)$/gm, '<li>$1</li>')
    .replaceAll(/^\d+\. (.*)$/gm, '<li>$1</li>')
    .replaceAll(/\n\n/g, '</p><p>')
    .replaceAll("\n", '<br />')

  html = html.replaceAll(/(<li>.*?<\/li>)+/g, '<ul>$&</ul>')

  // 5. Restore all shielded blocks
  html = html.replaceAll(/\uFFFF(\d+)\uFFFF/g, (_, i) => shields[Number(i)])

  if (!html.startsWith('<')) {
    html = '<p>' + html + '</p>'
  }

  return html
}

export const markdownSx = {
  '& a': { color: 'primary.main' },
  '& img': { maxWidth: '100%', height: 'auto' },
  '& table': { borderCollapse: 'collapse', width: '100%', my: 1 },
  '& th, & td': { border: '1px solid', borderColor: 'divider', p: 1, textAlign: 'left' },
  '& th': { fontWeight: 600, bgcolor: 'action.hover' },
  '& h1': { fontSize: '1.8em', fontWeight: 700, mt: 2, mb: 1 },
  '& h2': { fontSize: '1.5em', fontWeight: 700, mt: 2, mb: 1 },
  '& h3': { fontSize: '1.2em', fontWeight: 700, mt: 1.5, mb: 0.5 },
  '& p': { my: 1 },
  '& ul, & ol': { pl: 3, my: 1 },
  '& li': { my: 0.5 },
  '& code': { bgcolor: 'action.hover', px: 0.5, borderRadius: 0.5, fontFamily: 'monospace', fontSize: '0.9em' },
  '& pre': { bgcolor: 'grey.900', p: 2, borderRadius: 1, overflow: 'auto', '& code': { bgcolor: 'transparent', p: 0 } },
  '& blockquote': { borderLeft: '4px solid', borderColor: 'primary.main', pl: 2, ml: 0, opacity: 0.8, fontStyle: 'italic' },
  '& hr': { border: 'none', borderTop: '1px solid', borderColor: 'divider', my: 2 },
} as const

/* ------------------------------------------------------------------ */
/* Parsing IDs                                                        */
/* ------------------------------------------------------------------ */

export function parseNodeId(id: string) {
  const [connId, ...rest] = id.split(':')


return { connId, node: rest.join(':') }
}

export function parseVmId(id: string) {
  const [connId, node, type, vmid] = id.split(':')


return { connId, node, type, vmid }
}

/**
 * Resolve the native Proxmox web UI origin from a connection baseUrl.
 * Proxmox serves both its API and web interface on the same origin (port 8006
 * by default), so the connection baseUrl origin IS the web UI. Using the origin
 * also transparently handles the behind-a-reverse-proxy case (no hard-coded port).
 * Returns null for a missing or malformed baseUrl so callers can hide the link.
 */
export function proxmoxWebUiOrigin(baseUrl: string | null | undefined): string | null {
  if (!baseUrl) return null
  try {
    return new URL(baseUrl).origin
  } catch {
    return null
  }
}

/**
 * Resolve the native Proxmox web UI origin for a specific cluster node.
 * Keeps the connection baseUrl scheme + port but swaps the host for the node's
 * own management IP, so the link opens THAT node's web interface directly.
 * Falls back to the connection origin when:
 *  - behind a reverse proxy (node management IPs are internal/unreachable; only
 *    the proxied connection host is), or
 *  - the node IP is unknown / the baseUrl is malformed.
 */
export function proxmoxNodeWebUiOrigin(
  baseUrl: string | null | undefined,
  nodeIp: string | null | undefined,
  behindProxy?: boolean,
): string | null {
  if (behindProxy || !nodeIp || !baseUrl) return proxmoxWebUiOrigin(baseUrl)
  try {
    const u = new URL(baseUrl)
    u.hostname = nodeIp
    return u.origin
  } catch {
    return proxmoxWebUiOrigin(baseUrl)
  }
}

/* ------------------------------------------------------------------ */
/* Metric icon                                                        */
/* ------------------------------------------------------------------ */

export function getMetricIcon(label: string): string {
  const l = label.toLowerCase()

  if (l.includes('cpu')) return 'ri-cpu-line'
  if (l.includes('ram') || l.includes('memory')) return 'ri-ram-line'
  if (l.includes('storage') || l.includes('stockage') || l.includes('hd') || l.includes('disk')) return 'ri-hard-drive-2-line'
  if (l.includes('swap')) return 'ri-swap-line'
  if (l.includes('load')) return 'ri-dashboard-3-line'
  // Before the `io` test on purpose: "replication" itself contains "io", so
  // the generic I/O branch would swallow every replication metric.
  if (l.includes('rpo') || l.includes('replic')) return 'ri-timer-flash-line'
  if (l.includes('io')) return 'ri-time-line'
  // After the `io` test on purpose: an "IO latency" label keeps the historical
  // I/O icon, while a Ceph "OSD latency" (no "io" substring) lands here.
  if (l.includes('osd') || l.includes('latency')) return 'ri-speed-line'

return 'ri-bar-chart-line'
}

/* ------------------------------------------------------------------ */
/* RRD time-series helpers                                            */
/* ------------------------------------------------------------------ */

export function pickNumber(obj: any, keys: string[]): number | null {
  for (const k of keys) {
    const v = obj?.[k]
    const n = Number(v)

    if (Number.isFinite(n)) return n
  }


return null
}

export function buildSeriesFromRrd(raw: any[], maxMem?: number): SeriesPoint[] {
  const out: SeriesPoint[] = []

  for (const p of raw) {
    const tSec = pickNumber(p, ['time', 't', 'timestamp'])

    if (!tSec) continue
    const t = Math.round(tSec) * 1000

    const cpuRaw = pickNumber(p, ['cpu', 'cpu_avg', 'cpuutil', 'cpuused'])

    const cpuPctVal =
      cpuRaw == null ? undefined : Math.max(0, Math.min(100, Math.round(cpuRaw <= 1.5 ? cpuRaw * 100 : cpuRaw)))

    const memRaw = pickNumber(p, ['mem', 'mem_avg', 'memory', 'memused', 'memtotal'])
    const maxMemRaw = pickNumber(p, ['maxmem', 'max_mem', 'memtotal', 'total']) || maxMem

    let ramPctVal: number | undefined = undefined

    if (memRaw != null) {
      if (memRaw <= 1.5) {
        ramPctVal = Math.max(0, Math.min(100, Math.round(memRaw * 100)))
      } else if (maxMemRaw && maxMemRaw > 0) {
        ramPctVal = Math.max(0, Math.min(100, Math.round((memRaw / maxMemRaw) * 100)))
      }
    }

    const netIn = pickNumber(p, ['netin', 'net_in', 'nics_netin', 'network_in'])
    const netOut = pickNumber(p, ['netout', 'net_out', 'nics_netout', 'network_out'])

    const loadAvg = pickNumber(p, ['loadavg', 'load_avg', 'load'])

    const diskRead = pickNumber(p, ['diskread', 'disk_read'])
    const diskWrite = pickNumber(p, ['diskwrite', 'disk_write'])

    // Extended metrics (node-level, from PVE rrddata)
    const iowaitRaw = pickNumber(p, ['iowait', 'io_wait'])
    const iowait = iowaitRaw != null ? Math.max(0, Math.min(100, iowaitRaw <= 1.5 ? iowaitRaw * 100 : iowaitRaw)) : undefined

    const memAvailable = pickNumber(p, ['memavailable', 'mem_available'])
    const arcSize = pickNumber(p, ['arcsize', 'arc_size', 'zfs_arcsize'])

    // PSI (Pressure Stall Information), percentages (0-100). PVE 9 records
    // them in its rrddata for nodes and guests under `pressure<res><kind>`
    // (#1011); the other spellings are kept for the sources that used them.
    const psiCpuSome = pickNumber(p, ['pressurecpusome', 'cpu_some', 'psi_cpu_some']) ?? undefined
    const psiCpuFull = pickNumber(p, ['pressurecpufull', 'cpu_full', 'psi_cpu_full']) ?? undefined
    const psiIoSome = pickNumber(p, ['pressureiosome', 'io_some', 'psi_io_some']) ?? undefined
    const psiIoFull = pickNumber(p, ['pressureiofull', 'io_full', 'psi_io_full']) ?? undefined
    const psiMemSome = pickNumber(p, ['pressurememorysome', 'mem_some', 'psi_mem_some']) ?? undefined
    const psiMemFull = pickNumber(p, ['pressurememoryfull', 'mem_full', 'psi_mem_full']) ?? undefined

    out.push({
      t,
      cpuPct: cpuPctVal,
      ramPct: ramPctVal,
      loadAvg: loadAvg ?? undefined,
      netInBps: netIn ?? undefined,
      netOutBps: netOut ?? undefined,
      diskReadBps: diskRead ?? undefined,
      diskWriteBps: diskWrite ?? undefined,
      iowait,
      memAvailable: memAvailable ?? undefined,
      arcSize: arcSize ?? undefined,
      psiCpuSome,
      psiCpuFull,
      psiIoSome,
      psiIoFull,
      psiMemSome,
      psiMemFull,
    })
  }

  out.sort((a, b) => a.t - b.t)

return out
}

/**
 * RRD fetch for a preset timeframe or a custom window. `meta` says what the
 * route actually served (archive, resolution, whether the start had to be
 * clamped), which the UI shows next to the range so nobody reads a 30 min
 * average as if it were per-minute detail.
 */
export async function fetchRrdRange(
  connectionId: string,
  path: string,
  range: { timeframe: RrdTimeframe; window?: RrdWindow | null },
  signal?: AbortSignal
): Promise<{ rows: any[]; meta: RrdRangeMeta | null }> {
  const params = new URLSearchParams({ path, timeframe: range.timeframe })

  if (range.window) {
    params.set('from', String(range.window.from))
    params.set('to', String(range.window.to))
  }

  const url = `/api/v1/connections/${encodeURIComponent(connectionId)}/rrd?${params.toString()}`

  const res = await fetch(url, { cache: 'no-store', signal })
  const json = await res.json()

  if (!res.ok) {
    throw new Error(json?.error || `RRD HTTP ${res.status}`)
  }

  return { rows: asArray<any>(safeJson<any>(json)), meta: (json?.meta as RrdRangeMeta) ?? null }
}

export async function fetchRrd(connectionId: string, path: string, timeframe: RrdTimeframe, signal?: AbortSignal) {
  const { rows } = await fetchRrdRange(connectionId, path, { timeframe }, signal)

  return rows
}

/**
 * Batch RRD fetch: fetches RRD data for multiple paths on the same connection.
 * The batch route takes at most RRD_BATCH_MAX_PATHS paths per request, so a
 * longer list (every node of a large cluster) goes out as parallel requests
 * of that size, merged here. Returns a Map of path -> data[].
 */
export async function fetchRrdBatch(
  connectionId: string,
  paths: string[],
  timeframe: RrdTimeframe,
  signal?: AbortSignal,
  window?: RrdWindow | null
): Promise<Map<string, any[]>> {
  if (paths.length === 0) return new Map()

  // For a single path, fall back to the regular endpoint
  if (paths.length === 1) {
    const { rows } = await fetchRrdRange(connectionId, paths[0], { timeframe, window }, signal)

    return new Map([[paths[0], rows]])
  }

  const chunks: string[][] = []
  for (let i = 0; i < paths.length; i += RRD_BATCH_MAX_PATHS) {
    chunks.push(paths.slice(i, i + RRD_BATCH_MAX_PATHS))
  }

  const dataMap = new Map<string, any[]>()
  const chunkMaps = await Promise.all(chunks.map(chunk => postRrdBatch(connectionId, chunk, timeframe, signal, window)))
  for (const chunkMap of chunkMaps) {
    for (const [path, data] of chunkMap) dataMap.set(path, data)
  }
  return dataMap
}

/** One request to the batch route, for a list the route accepts whole. */
async function postRrdBatch(
  connectionId: string,
  paths: string[],
  timeframe: RrdTimeframe,
  signal?: AbortSignal,
  window?: RrdWindow | null
): Promise<Map<string, any[]>> {
  const url = `/api/v1/connections/${encodeURIComponent(connectionId)}/rrd/batch`
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(window ? { paths, timeframe, from: window.from, to: window.to } : { paths, timeframe }),
    cache: 'no-store',
    signal,
  })
  const json = await res.json()

  if (!res.ok) {
    throw new Error(json?.error || `RRD batch HTTP ${res.status}`)
  }

  const dataMap = new Map<string, any[]>()
  const rawMap = json?.data || {}
  for (const [path, data] of Object.entries(rawMap)) {
    dataMap.set(path, asArray<any>(safeJson<any>({ data })))
  }
  return dataMap
}

const MIGRATION_SOURCE_API_PREFIXES = new Set(['xcpng', 'nutanix', 'hyperv'])

/** API prefix of a migration source's routes (/api/v1/<prefix>/<id>/vms); VMware and vCenter share 'vmware'. */
export function migrationSourceApiPrefix(type: string | null | undefined): string {
  return type && MIGRATION_SOURCE_API_PREFIXES.has(type) ? type : 'vmware'
}

/**
 * One `netN` entry of a QEMU or LXC config, as the Hardware tab lists it.
 * `trunks` keeps the Proxmox VE syntax ("225;230;605-606"): the VLANs a trunk
 * NIC carries, shown next to the bridge and the VLAN tag.
 */
export function parseGuestNic(id: string, netStr: unknown): Record<string, any> {
  const netInfoItem: Record<string, any> = { id, rawValue: String(netStr) }

  for (const part of String(netStr).split(',')) {
    const [k, v] = part.split('=')

    // Common to QEMU and LXC
    if (k === 'bridge') netInfoItem.bridge = v
    else if (k === 'tag') netInfoItem.tag = Number(v)
    else if (k === 'trunks') netInfoItem.trunks = v
    else if (k === 'firewall') netInfoItem.firewall = v === '1'
    else if (k === 'link_down') netInfoItem.linkDown = v === '1'
    else if (k === 'rate') netInfoItem.rate = Number(v)
    else if (k === 'mtu') netInfoItem.mtu = Number(v)
    // QEMU-only
    else if (k === 'queues') netInfoItem.queues = Number(v)
    else if (QEMU_NIC_MODELS.has(k)) {
      netInfoItem.model = k
      netInfoItem.macaddr = v
    }
    // LXC-only
    else if (k === 'name') netInfoItem.name = v
    else if (k === 'hwaddr') netInfoItem.macaddr = v
    else if (k === 'ip') netInfoItem.ip = v
    else if (k === 'gw') netInfoItem.gw = v
    else if (k === 'ip6') netInfoItem.ip6 = v
    else if (k === 'gw6') netInfoItem.gw6 = v
    else if (k === 'host-managed') netInfoItem.hostmanaged = v === '1'
  }

  return netInfoItem
}

/**
 * Detail payload of one inventory selection. `signal` cancels every request
 * of the load, including the follow-up ones it has not sent yet, once the
 * selection it was started for is no longer the current one.
 */
export async function fetchDetails(sel: InventorySelection, signal?: AbortSignal): Promise<DetailsPayload | null> {
  // Root / section selections don't have details — skip fetching
  if (sel.type === 'root' || sel.type === 'storage-root' || sel.type === 'network-root' || sel.type === 'backup-root' || sel.type === 'migration-root' || sel.type === 'kubernetes-root' || sel.type === 'kubernetes-cluster' || sel.type === 'net-conn' || sel.type === 'net-node' || sel.type === 'net-vlan' || sel.type === 'net-bridge' || sel.type === 'tvnet' || sel.type === 'storage-cluster' || sel.type === 'storage-node') return null

  const lastUpdated = new Date().toLocaleString()

  if (sel.type === 'cluster') {
    const [connR, nodesR, resourcesR, cephR, storageR] = await Promise.all([
      fetch(`/api/v1/connections/${encodeURIComponent(sel.id)}`, { cache: 'no-store', signal }),
      fetch(`/api/v1/connections/${encodeURIComponent(sel.id)}/nodes`, { cache: 'no-store', signal }),
      fetch(`/api/v1/connections/${encodeURIComponent(sel.id)}/resources`, { cache: 'no-store', signal }),
      fetch(`/api/v1/connections/${encodeURIComponent(sel.id)}/ceph/status`, { cache: 'no-store', signal }).catch(() => null),
      fetch(`/api/v1/connections/${encodeURIComponent(sel.id)}/storage`, { cache: 'no-store', signal }).catch(() => null),
    ])

    let connName = sel.id
    let cephHealth: string | undefined

    try {
      if (connR.ok) {
        const connData = await connR.json()
        connName = connData?.data?.name || connData?.name || sel.id
      }
    } catch {}

    if (cephR?.ok) {
      try {
        const cephData = await cephR.json()
        const healthData = cephData.data?.health || cephData.health
        if (typeof healthData === 'string') {
          cephHealth = healthData
        } else if (healthData?.status) {
          cephHealth = healthData.status
        }
      } catch {}
    }

    let nodesJson: any
    let nodes: any[]
    let guests: any[]
    try {
      nodesJson = await nodesR.json()
      nodes = asArray<any>(safeJson(nodesJson))
    } catch {
      throw new Error('Failed to load cluster data — please retry')
    }
    const connectedNode = nodesJson?.connectedNode || null
    try {
      guests = asArray<any>(safeJson(await resourcesR.json()))
    } catch {
      guests = []
    }

    const onlineNodes = nodes.filter((n: any) => n.status === 'online').length
    const runningVMs = guests.filter((g: any) => g.status === 'running').length
    const totalVMs = guests.length

    let totalCpuWeighted = 0
    let totalCpuCores = 0
    let totalMem = 0
    let totalMaxMem = 0
    let totalDisk = 0
    let totalMaxDisk = 0

    for (const n of nodes) {
      const cores = Number(n.maxcpu ?? 0)
      totalCpuWeighted += Number(n.cpu ?? 0) * cores
      totalCpuCores += cores
      totalMem += Number(n.mem ?? 0)
      totalMaxMem += Number(n.maxmem ?? 0)
    }

    // Aggregate real storage from /storage API (already deduplicated)
    if (storageR?.ok) {
      try {
        const storageJson = await storageR.json()
        const storageList = storageJson.data || []
        for (const s of storageList) {
          totalDisk += Number(s.used ?? 0)
          totalMaxDisk += Number(s.total ?? 0)
        }
      } catch {}
    }

    // Fallback to node rootfs if storage API failed
    if (totalMaxDisk === 0) {
      for (const n of nodes) {
        totalDisk += Number(n.disk ?? 0)
        totalMaxDisk += Number(n.maxdisk ?? 0)
      }
    }

    const avgCpuPct = totalCpuCores > 0 ? Math.round((totalCpuWeighted / totalCpuCores) * 100) : 0
    const memPctVal = totalMaxMem > 0 ? pct(totalMem, totalMaxMem) : 0
    const diskPctVal = totalMaxDisk > 0 ? pct(totalDisk, totalMaxDisk) : 0

    const nodesData = nodes.map((n: any) => {
      const vmCount = guests.filter((g: any) => g.node === n.node).length

      return {
        id: `${sel.id}:${n.node}`,
        connId: sel.id,
        node: n.node,
        name: n.node,
        status: (n.hastate === 'maintenance' || n.maintenance === 'maintenance') ? 'maintenance' as const : n.status === 'online' ? 'online' as const : 'offline' as const,
        cpu: cpuPct(n.cpu),
        ram: pct(Number(n.mem ?? 0), Number(n.maxmem ?? 0)),
        storage: pct(Number(n.disk ?? 0), Number(n.maxdisk ?? 0)),
        vms: vmCount,
        uptime: Number(n.uptime ?? 0),
        ip: n.ip || undefined,
        pveversion: n.pveversion || undefined,
      }
    })

    const allVms = guests.map((g: any) => ({
      id: `${sel.id}:${g.node}:${g.type}:${g.vmid}`,
      connId: sel.id,
      node: g.node,
      vmid: g.vmid,
      name: g.name || `VM ${g.vmid}`,
      status: g.status,
      type: g.type,
      template: g.template === 1,
      cpu: cpuPct(g.cpu),
      cpuPct: cpuPct(g.cpu),
      ram: pct(Number(g.mem ?? 0), Number(g.maxmem ?? 0)),
      memPct: pct(Number(g.mem ?? 0), Number(g.maxmem ?? 0)),
      maxmem: Number(g.maxmem ?? 0),
      disk: Number(g.disk ?? 0),
      maxdisk: Number(g.maxdisk ?? 0),
      diskTotal: g.diskTotal,
      uptime: Number(g.uptime ?? 0),
      tags: parseTags(g.tags),
      isCluster: nodes.length > 1,
      lock: g.lock,
    }))

    return {
      kindLabel: 'CLUSTER',
      title: connName,
      subtitle: undefined,
      breadcrumb: ['Infrastructure', 'Inventaire', 'Cluster', connName],
      status: onlineNodes === nodes.length ? 'ok' : onlineNodes > 0 ? 'warn' : 'crit',
      tags: [],
      kpis: [
        { label: 'Nodes', value: `${onlineNodes}/${nodes.length}` },
        { label: 'VMs', value: `${runningVMs}/${totalVMs}` },
      ],
      metrics: {
        cpu: { label: 'CPU (avg)', pct: avgCpuPct, used: avgCpuPct, max: 100 },
        ram: { label: 'RAM (total)', pct: memPctVal, used: totalMem, max: totalMaxMem },
        storage: { label: 'Storage (total)', pct: diskPctVal, used: totalDisk, max: totalMaxDisk },
      },
      properties: [],
      lastUpdated,
      connectedNode,
      nodesData,
      allVms,
      vmsCount: totalVMs,
      cephHealth,
    }
  }

  if (sel.type === 'node') {
    const { connId, node } = parseNodeId(sel.id)

    // First: fetch nodes list to check if node is online
    const nodesR = await fetch(`/api/v1/connections/${encodeURIComponent(connId)}/nodes`, { cache: 'no-store', signal })
    let nodes: any[]
    try {
      nodes = asArray<any>(safeJson(await nodesR.json()))
    } catch {
      throw new Error('Failed to load node data — please retry')
    }
    const n = nodes.find((x: any) => String(x.node) === String(node))

    if (!n) throw new Error('Node not found')

    const isCluster = nodes.length > 1
    const isOnline = n.status === 'online'

    // If node is offline, return minimal payload immediately (no slow API calls)
    if (!isOnline) {
      return {
        kindLabel: 'HOST',
        title: node,
        subtitle: '',
        breadcrumb: ['Infrastructure', 'Inventaire', node],
        status: 'crit' as Status,
        tags: [],
        kpis: [],
        metrics: {},
        vmsData: [],
        properties: [],
        lastUpdated: '',
        hostInfo: { uptime: 0 },
        isCluster,
      } satisfies DetailsPayload
    }

    // Node is online — fetch all details in parallel
    const [statusR, resourcesR, versionR, subscriptionR, updatesR, maintenanceR] = await Promise.all([
      fetch(`/api/v1/connections/${encodeURIComponent(connId)}/nodes/${encodeURIComponent(node)}/status`, { cache: 'no-store', signal }).catch(() => null),
      fetch(`/api/v1/connections/${encodeURIComponent(connId)}/resources`, { cache: 'no-store', signal }).catch(() => null),
      fetch(`/api/v1/connections/${encodeURIComponent(connId)}/version`, { cache: 'no-store', signal }).catch(() => null),
      fetch(`/api/v1/connections/${encodeURIComponent(connId)}/nodes/${encodeURIComponent(node)}/subscription`, { cache: 'no-store', signal }).catch(() => null),
      fetch(`/api/v1/connections/${encodeURIComponent(connId)}/nodes/${encodeURIComponent(node)}/apt`, { cache: 'no-store', signal }).catch(() => null),
      fetch(`/api/v1/connections/${encodeURIComponent(connId)}/nodes/${encodeURIComponent(node)}/maintenance`, { cache: 'no-store', signal }).catch(() => null),
    ])

    let vmsData: DetailsPayload['vmsData'] = []

    if (resourcesR && resourcesR.ok) {
      try {
        const resources = asArray<any>(safeJson(await resourcesR.json()))

        const nodeVms = resources.filter((r: any) =>
          r.node === node && (r.type === 'qemu' || r.type === 'lxc')
        )

        vmsData = nodeVms.map((vm: any) => ({
          id: `${connId}:${vm.node}:${vm.type}:${vm.vmid}`,
          connId,
          node: vm.node,
          vmid: vm.vmid,
          name: vm.name || `VM ${vm.vmid}`,
          type: vm.type as 'qemu' | 'lxc',
          status: vm.status || 'unknown',
          cpu: vm.status === 'running' ? cpuPct(vm.cpu) : undefined,
          maxcpu: vm.maxcpu ?? undefined,
          ram: vm.status === 'running' ? pct(Number(vm.mem ?? 0), Number(vm.maxmem ?? 0)) : undefined,
          mem: Number(vm.mem ?? 0),
          maxmem: Number(vm.maxmem ?? 0),
          disk: Number(vm.disk ?? 0),
          maxdisk: Number(vm.maxdisk ?? 0),
          diskTotal: vm.diskTotal,
          uptime: Number(vm.uptime ?? 0),
          tags: parseTags(vm.tags),
          template: vm.template === 1,
          isCluster,
          lock: vm.lock,
        }))
      } catch {}
    }

    let statusData: any = null

    if (statusR && statusR.ok) {
      try {
        statusData = safeJson<any>(await statusR.json())
      } catch {}
    }

    let versionData: any = null

    if (versionR && versionR.ok) {
      try {
        versionData = safeJson<any>(await versionR.json())
      } catch {}
    }

    let subscriptionData: any = null

    if (subscriptionR && subscriptionR.ok) {
      try {
        const subResponse = await subscriptionR.json()
        subscriptionData = subResponse?.data || null
      } catch {}
    }

    let updatesData: any[] = []

    if (updatesR && updatesR.ok) {
      try {
        const updResponse = await updatesR.json()
        updatesData = updResponse?.data || []
      } catch {}
    }

    let maintenanceValue: string | undefined

    if (maintenanceR && maintenanceR.ok) {
      try {
        const maintData = await maintenanceR.json()
        maintenanceValue = maintData?.data?.maintenance || undefined
      } catch {}
    }

    const c = cpuPct(n.cpu)
    const r = pct(Number(n.mem ?? 0), Number(n.maxmem ?? 0))
    const d = pct(Number(n.disk ?? 0), Number(n.maxdisk ?? 0))

    const swapUsed = Number(statusData?.swap?.used ?? 0)
    const swapTotal = Number(statusData?.swap?.total ?? 0)
    const swapPctVal = swapTotal > 0 ? pct(swapUsed, swapTotal) : 0

    const uptimeSec = Number(n.uptime ?? statusData?.uptime ?? 0)

    const cpuInfoData = statusData?.cpuinfo || {}
    const cpuModel = cpuInfoData.model || cpuInfoData.cpus ? `${cpuInfoData.cpus || '?'} x ${cpuInfoData.model || 'Unknown'}` : null
    const cpuCoresVal = cpuInfoData.cores
    const cpuSocketsVal = cpuInfoData.sockets

    // Logical CPUs (threads), the denominator the provisioned-vCPU ratio is
    // stated against on the summary — #969. /cluster/resources' maxcpu says the
    // same thing for a node, so it covers a status route that omits cpuinfo.
    const cpuTotalVal = Number(cpuInfoData.cpus ?? n.maxcpu ?? 0) || undefined

    const kernelVersion = statusData?.kversion || statusData?.['kernel-version'] || null

    let pveVersionRaw = statusData?.pveversion || versionData?.version || null

    let pveVersion = pveVersionRaw

    if (pveVersionRaw && pveVersionRaw.includes('/')) {
      const parts = pveVersionRaw.split('/')

      pveVersion = parts[1] || pveVersionRaw
    }

    const bootMode = statusData?.['boot-info']?.mode?.toUpperCase() || null

    let loadAvg: string | null = null

    if (statusData?.loadavg) {
      if (Array.isArray(statusData.loadavg)) {
        loadAvg = statusData.loadavg
          .map((v: any) => {
            const num = Number(v)


return Number.isFinite(num) ? num.toFixed(2) : String(v)
          })
          .join(', ')
      } else {
        loadAvg = String(statusData.loadavg)
      }
    }

    const ioDelayRaw = statusData?.wait
    const ioDelay = ioDelayRaw != null && Number.isFinite(Number(ioDelayRaw)) ? Number(ioDelayRaw) * 100 : null

    const ksmSharing = statusData?.ksm?.shared ?? null

    const isPartOfCluster = nodes.length > 1
    let clusterName: string | null = null

    if (isPartOfCluster) {
      try {
        const clusterStatusR = await fetch(`/api/v1/connections/${encodeURIComponent(connId)}/cluster`, { cache: 'no-store', signal })
        if (clusterStatusR.ok) {
          const clusterData = await clusterStatusR.json()
          clusterName = clusterData?.data?.name || 'Cluster'
        }
      } catch {
        clusterName = 'Cluster'
      }
    }

    return {
      kindLabel: 'HOST',
      title: node,
      subtitle: undefined,
      breadcrumb: ['Infrastructure', 'Inventaire', 'Host', node],
      status: n.status === 'online' ? 'ok' : 'crit',
      tags: [],
      kpis: [],
      metrics: {
        cpu: { label: 'CPU', pct: c, used: c, max: 100 },
        ram: { label: 'RAM', pct: r, used: Number(n.mem ?? 0), max: Number(n.maxmem ?? 0) },
        storage: { label: 'Storage', pct: d, used: Number(n.disk ?? 0), max: Number(n.maxdisk ?? 0) },
        swap: swapTotal > 0 ? { label: 'SWAP', pct: swapPctVal, used: swapUsed, max: swapTotal } : undefined,
      },
      properties: [],
      lastUpdated,
      hostInfo: {
        uptime: uptimeSec,
        cpuModel: cpuModel,
        cpuCores: cpuCoresVal,
        cpuSockets: cpuSocketsVal,
        cpuTotal: cpuTotalVal,
        kernelVersion,
        pveVersion,
        bootMode,
        loadAvg,
        ioDelay,
        ksmSharing,
        updates: updatesData || [],
        subscription: subscriptionData,
        maintenance: maintenanceValue,
      },
      vmsData,
      clusterName,
      isCluster,
      nodeIp: n.ip ?? null,
    }
  }

  if (sel.type === 'vm') {
    const { connId, node, type, vmid } = parseVmId(sel.id)

    const [resourcesR, nodesR, configR, nodeStatusR] = await Promise.all([
      fetch(`/api/v1/connections/${encodeURIComponent(connId)}/resources`, { cache: 'no-store', signal }),
      fetch(`/api/v1/connections/${encodeURIComponent(connId)}/nodes`, { cache: 'no-store', signal }),
      fetch(`/api/v1/connections/${encodeURIComponent(connId)}/guests/${type}/${encodeURIComponent(node)}/${encodeURIComponent(vmid)}/config`, { cache: 'no-store', signal }).catch(() => null),
      fetch(`/api/v1/connections/${encodeURIComponent(connId)}/nodes/${encodeURIComponent(node)}/status`, { cache: 'no-store', signal }).catch(() => null),
    ])

    let resources: any[]
    let nodes: any[]
    try {
      resources = asArray<any>(safeJson(await resourcesR.json()))
    } catch {
      resources = []
    }
    try {
      nodes = asArray<any>(safeJson(await nodesR.json()))
    } catch {
      throw new Error('Failed to load VM data — please retry')
    }

    // Locate the VM in /cluster/resources. After an intra-cluster qmigrate
    // the URL still references the source node but PVE has moved the VM —
    // try a strict match first, then fall back to a node-agnostic match
    // so the detail panel keeps working without forcing a manual refresh.
    let g = resources.find(
      (x: any) => String(x.node) === String(node) && String(x.type) === String(type) && String(x.vmid) === String(vmid)
    )
    let effectiveNode = node
    if (!g) {
      const moved = resources.find(
        (x: any) => String(x.type) === String(type) && String(x.vmid) === String(vmid) && typeof x.node === 'string'
      )
      if (moved) {
        g = moved
        effectiveNode = String(moved.node)
      }
    }
    if (!g) throw new Error('VM not found')

    let nodeStatusData: any = null
    if (effectiveNode === node && nodeStatusR && nodeStatusR.ok) {
      try {
        const json = await nodeStatusR.json()
        nodeStatusData = json?.data || json
      } catch {}
    } else if (effectiveNode !== node) {
      // VM moved — refetch the host node status for the new location.
      try {
        const r = await fetch(`/api/v1/connections/${encodeURIComponent(connId)}/nodes/${encodeURIComponent(effectiveNode)}/status`, { cache: 'no-store', signal })
        if (r.ok) {
          const json = await r.json()
          nodeStatusData = json?.data || json
        }
      } catch {}
    }

    const isCluster = nodes.length > 1

    const hostNode = nodes.find((n: any) => n.node === effectiveNode)
    const nodeCpuInfo = nodeStatusData?.cpuinfo || {}
    const nodeCapacity = {
      maxCpu: hostNode?.maxcpu || 128,
      maxMem: hostNode?.maxmem || 128 * 1024 * 1024 * 1024,
      hostSockets: nodeCpuInfo.sockets || undefined,
      hostCoresPerSocket: nodeCpuInfo.cores || undefined,
    }

    const c = cpuPct(g.cpu)
    const r = pct(Number(g.mem ?? 0), Number(g.maxmem ?? 0))
    const d = pct(Number(g.disk ?? 0), Number(g.maxdisk ?? 0))

    const vmTags = parseTags(g.tags)

    let cpuInfoVal: any = {}
    let memoryInfo: any = {}
    let systemInfo: any = {}
    let disksInfo: any[] = []
    let networkInfo: any[] = []
    let otherHardwareInfo: any[] = []
    let optionsInfo: any = {}
    let cloudInitConfig: any = null
    let pendingKeys: string[] = []
    let name = g.name || `VM ${vmid}`
    let description = ''

    if (configR && configR.ok) {
      try {
        const configData = await configR.json()
        const config = configData?.data || configData

        // A container has no `name`: PVE keeps its display name in `hostname` (#566).
        name = config.name || config.hostname || name
        // #1596: the secure notes block is the Notes tab's; the config route keeps it on save.
        description = splitSecureBlock(config.description || '').content

        const pending = config.pending || {}
        pendingKeys = Object.keys(pending).filter(k => k !== 'delete')

        // Parse CPU type and flags from cpu field (e.g. "host,flags=+aes;-pcid")
        const cpuRaw = config.cpu || 'kvm64'
        const cpuParts = cpuRaw.split(',')
        const cpuTypeVal = cpuParts[0] || 'kvm64'
        const cpuFlagsMap: Record<string, '+' | '-'> = {}
        const flagsPart = cpuParts.find((p: string) => p.startsWith('flags='))
        if (flagsPart) {
          flagsPart.replaceAll('flags=', '').split(';').forEach((f: string) => {
            if (f.startsWith('+') || f.startsWith('-')) {
              cpuFlagsMap[f.slice(1)] = f[0] as '+' | '-'
            }
          })
        }

        cpuInfoVal = {
          sockets: config.sockets || 1,
          cores: config.cores || 1,
          type: cpuTypeVal,
          flags: cpuFlagsMap,
          cpulimit: parseCpuLimit(config.cpulimit),
          cpuunits: config.cpuunits,
          numa: config.numa === 1 || config.numa === true,
          pending: (pending.sockets !== undefined || pending.cores !== undefined || pending.cpu !== undefined || pending.cpulimit !== undefined) ? {
            sockets: pending.sockets,
            cores: pending.cores,
            cpu: pending.cpu,
            cpulimit: parseCpuLimit(pending.cpulimit),
          } : undefined,
        }

        // PVE's `memory` is a property string whose default key is the online
        // amount, so read that out instead of dropping a string into a
        // numeric field.
        const memoryCurrent = parseMemoryProperty(config.memory).current ?? 512
        const pendingMemory = pending.memory !== undefined
          ? (parseMemoryProperty(pending.memory).current ?? pending.memory)
          : undefined

        memoryInfo = {
          memory: memoryCurrent,
          balloon: config.balloon !== undefined ? config.balloon : memoryCurrent,
          shares: config.shares,
          swap: config.swap ?? 0,
          pending: (pending.memory !== undefined || pending.balloon !== undefined || pending.swap !== undefined) ? {
            memory: pendingMemory,
            balloon: pending.balloon,
            swap: pending.swap,
          } : undefined,
        }

        systemInfo = {
          bios: config.bios || 'seabios',
          machine: config.machine || '',
          vga: config.vga || 'std',
          scsihw: config.scsihw || 'virtio-scsi-single',
        }

        Object.keys(config).forEach(key => {
          if (/^(scsi|ide|sata|virtio)\d+$/.exec(key) || key === 'rootfs' || /^mp\d+$/.exec(key)) {
            const diskStr = config[key]

            const parts = String(diskStr).split(',')
            const storagePart = parts[0].split(':')
            const sizeMatch = diskStr.match(/(?:^|,)size=(\d+(?:\.\d+)?[KMGT]?)/i)

            const isCdrom = diskStr.includes('media=cdrom') || storagePart[0] === 'none' || String(diskStr) === 'cdrom'

            // PVE stores the Cloud-Init drive as a media=cdrom entry backed by a
            // real `vm-<vmid>-cloudinit` volume, so it is not a CD-ROM at all and
            // must not be offered the ISO editor (issue #735 recette).
            const isCloudInit = /vm-\d+-cloudinit(\.\w+)?$/.test(parts[0])
            const isMountpoint = key === 'rootfs' || /^mp\d+$/.exec(key)
            const mountpointMatch = isMountpoint ? diskStr.match(/mp=([^,]+)/) : null

            disksInfo.push({
              id: key,
              storage: storagePart[0] || 'unknown',
              // Whole volume ID (`storage:vm-100-disk-0`), shown as the PVE GUI
              // does so disks sharing a storage can be told apart.
              volume: parts[0],
              size: isCdrom ? '-' : (sizeMatch ? sizeMatch[1] : 'unknown'),
              format: isCdrom ? 'cdrom' : parseDiskFormat(String(diskStr)),
              cache: diskStr.match(/cache=(\w+)/)?.[1],
              iothread: diskStr.includes('iothread=1'),
              discard: diskStr.includes('discard=on'),
              ssd: diskStr.includes('ssd=1'),
              backup: !diskStr.includes('backup=0'),
              replicate: !diskStr.includes('replicate=0'),
              aio: diskStr.match(/aio=(\w+)/)?.[1],
              ro: diskStr.includes('ro=1'),
              mbps_rd: diskStr.match(/mbps_rd=(\d+)/)?.[1] ? Number(diskStr.match(/mbps_rd=(\d+)/)?.[1]) : undefined,
              mbps_wr: diskStr.match(/mbps_wr=(\d+)/)?.[1] ? Number(diskStr.match(/mbps_wr=(\d+)/)?.[1]) : undefined,
              iops_rd: diskStr.match(/iops_rd=(\d+)/)?.[1] ? Number(diskStr.match(/iops_rd=(\d+)/)?.[1]) : undefined,
              iops_wr: diskStr.match(/iops_wr=(\d+)/)?.[1] ? Number(diskStr.match(/iops_wr=(\d+)/)?.[1]) : undefined,
              isCdrom,
              isCloudInit,
              mountpoint: mountpointMatch?.[1] || (key === 'rootfs' ? '/' : undefined),
              rawValue: String(diskStr),
            })
          }
        })

        Object.keys(config).forEach(key => {
          if (/^net\d+$/.exec(key)) {
            const netInfoItem = parseGuestNic(key, config[key])

            networkInfo.push(netInfoItem)
          }
        })

        // Parse unused disks (unused0, unused1, ...)
        Object.keys(config).forEach(key => {
          if (/^unused\d+$/.exec(key)) {
            disksInfo.push({
              id: key,
              storage: String(config[key]).split(':')[0] || 'unknown',
              size: '-',
              format: '-',
              isUnused: true,
              rawValue: String(config[key]),
            })
          }
        })

        // Parse EFI disk and TPM state as disks (they are stored on storage)
        Object.keys(config).forEach(key => {
          const val = String(config[key])
          if (/^efidisk\d+$/.test(key)) {
            const storagePart = val.split(',')[0].split(':')
            const sizeMatch = /(?:^|,)size=(\d+(?:\.\d+)?[KMGT]?)/i.exec(val)
            disksInfo.push({
              id: key,
              storage: storagePart[0] || 'unknown',
              volume: val.split(',')[0],
              size: sizeMatch ? sizeMatch[1] : '4M',
              format: 'EFI',
              isEfi: true,
              rawValue: val,
            })
          } else if (/^tpmstate\d+$/.test(key)) {
            const storagePart = val.split(',')[0].split(':')
            const versionMatch = /version=v(\d+\.\d+)/.exec(val)
            disksInfo.push({
              id: key,
              storage: storagePart[0] || 'unknown',
              volume: val.split(',')[0],
              size: '4M',
              format: versionMatch ? `TPM v${versionMatch[1]}` : 'TPM',
              isTpm: true,
              rawValue: val,
            })
          }
        })

        // Parse other hardware: USB, PCI passthrough, serial ports, audio, RNG
        Object.keys(config).forEach(key => {
          const val = String(config[key])
          if (/^usb\d+$/.test(key)) {
            otherHardwareInfo.push({
              id: key,
              type: 'usb',
              label: passthroughLabel('USB', val),
              rawValue: val,
            })
          } else if (/^hostpci\d+$/.test(key)) {
            otherHardwareInfo.push({
              id: key,
              type: 'pci',
              label: passthroughLabel('PCI', val),
              rawValue: val,
            })
          } else if (/^serial\d+$/.test(key)) {
            otherHardwareInfo.push({
              id: key,
              type: 'serial',
              label: `Serial Port`,
              rawValue: val,
            })
          } else if (/^audio\d+$/.test(key)) {
            const deviceMatch = /device=([^,]+)/.exec(val)
            otherHardwareInfo.push({
              id: key,
              type: 'audio',
              label: `Audio${deviceMatch ? ` (${deviceMatch[1]})` : ''}`,
              rawValue: val,
            })
          } else if (key === 'rng0') {
            otherHardwareInfo.push({
              id: key,
              type: 'rng' as any,
              label: 'VirtIO RNG',
              rawValue: val,
            })
          }
        })

        // Options pending keys: the subset of PVE config keys that map to
        // VM options (boot order, hotplug, ACPI, KVM, agent, etc.). We track
        // which ones have pending values so the Options tab can show change
        // indicators + a revert button, mirroring what we do in Hardware.
        const optionsPendingKeys = [
          'onboot', 'startup', 'boot', 'hotplug', 'acpi', 'kvm',
          'freeze', 'localtime', 'agent', 'tablet', 'protection',
          'ostype', 'scsihw', 'spice_enhancements', 'vmstatestorage',
          'startdate', 'sev',
          // LXC-only options (#566)
          'hostname', 'features',
        ].filter(k => pending[k] !== undefined)

        optionsInfo = {
          scsihw: config.scsihw || 'virtio-scsi-single',
          onboot: config.onboot === 1 || config.onboot === true,
          protection: config.protection === 1 || config.protection === true,
          startAtBoot: config.onboot === 1 || config.onboot === true,
          startupOrder: config.startup || 'order=any',
          ostype: config.ostype || 'other',
          bootOrder: config.boot || '',
          useTablet: isTabletEnabled(config.tablet, config.vga),
          hotplug: config.hotplug === 1 || config.hotplug === '1' ? 'disk,network,usb,memory,cpu' : (typeof config.hotplug === 'string' ? config.hotplug.toLowerCase() : 'disk,network,usb'),
          acpi: config.acpi !== 0 && config.acpi !== false,
          kvmEnabled: config.kvm !== 0 && config.kvm !== false,
          freezeCpu: config.freeze === 1 || config.freeze === true,
          useLocalTime: config.localtime === 1 || config.localtime === true ? 'yes' : 'default',
          rtcStartDate: config.startdate || 'now',
          smbiosUuid: config.smbios1?.match(/uuid=([^,]+)/)?.[1] || 'Auto-generated',
          agentEnabled: config.agent && (String(config.agent).startsWith('1') || String(config.agent).includes('enabled=1')),
          spiceEnhancements: config.spice_enhancements || 'none',
          // Empty = automatic: the edit dialog starts blank and an emptied
          // field clears the key (roadmap#201).
          vmStateStorage: config.vmstatestorage || '',
          // PVE names the key `amd-sev` (type=std|es|snp,...).
          amdSEV: config['amd-sev'] ? String(config['amd-sev']) : '',
          // LXC-only (#566): the display name lives in `hostname`, the privilege
          // level is fixed at creation, `features` is the raw property string
          // the Features dialog edits.
          hostname: typeof config.hostname === 'string' ? config.hostname : undefined,
          unprivileged: config.unprivileged === 1 || config.unprivileged === true,
          features: typeof config.features === 'string' ? config.features : '',
          // Pending keys specific to options (for the revert button in Options tab)
          pendingKeys: optionsPendingKeys,
          // Raw pending values so the Options tab can show old→new indicators
          // per row (strikethrough old + orange new, like Proxmox native UI).
          pendingValues: optionsPendingKeys.length > 0
            ? Object.fromEntries(optionsPendingKeys.map(k => [k, pending[k]]))
            : undefined,
        }

        // Cloud-Init extraction
        const ciFields: Record<string, any> = {}
        let hasCloudInit = false

        if (config.ciuser !== undefined) { ciFields.ciuser = config.ciuser; hasCloudInit = true }
        if (config.cipassword !== undefined) { ciFields.cipassword = '********'; hasCloudInit = true }
        if (config.citype !== undefined) { ciFields.citype = config.citype; hasCloudInit = true }
        if (config.nameserver !== undefined) { ciFields.nameserver = config.nameserver; hasCloudInit = true }
        if (config.searchdomain !== undefined) { ciFields.searchdomain = config.searchdomain; hasCloudInit = true }
        if (config.cicustom !== undefined) { ciFields.cicustom = config.cicustom; hasCloudInit = true }
        if (config.sshkeys !== undefined) {
          try { ciFields.sshkeys = decodeURIComponent(config.sshkeys) } catch { ciFields.sshkeys = config.sshkeys }
          hasCloudInit = true
        }

        const ipconfigs: Record<string, string> = {}
        Object.keys(config).forEach(key => {
          if (/^ipconfig\d+$/.test(key)) {
            ipconfigs[key] = config[key]
            hasCloudInit = true
          }
        })
        if (Object.keys(ipconfigs).length > 0) ciFields.ipconfigs = ipconfigs

        // Detect cloud-init drive in disks
        const allDiskKeys = Object.keys(config).filter(k => /^(scsi|ide|sata|virtio)\d+$/.test(k))
        for (const dk of allDiskKeys) {
          if (String(config[dk]).includes('cloudinit')) {
            ciFields.drive = dk
            hasCloudInit = true
            break
          }
        }

        cloudInitConfig = hasCloudInit ? ciFields : null
      } catch (e) {
        console.error('Error parsing config:', e)
      }
    }

    return {
      kindLabel: type === 'lxc' ? 'LXC' : 'VM',
      title: name,
      subtitle: `${String(type).toUpperCase()} • ${effectiveNode} • #${vmid}`,
      breadcrumb: ['Infrastructure', 'Inventaire', 'VM', String(vmid)],
      movedTo: effectiveNode !== node ? effectiveNode : undefined,
      status: g.status === 'running' ? 'ok' : 'unknown',
      vmRealStatus: g.status,
      tags: vmTags,
      kpis: [{ label: 'State', value: g.status === 'running' ? 'Running' : 'Stopped' }],
      metrics: {
        cpu: { label: 'CPU', pct: c },
        ram: { label: 'RAM', pct: r, used: Number(g.mem ?? 0), max: Number(g.maxmem ?? 0) },
        storage: { label: 'Storage', pct: d, used: Number(g.disk ?? 0), max: Number(g.maxdisk ?? 0) },
      },
      properties: [],
      lastUpdated,
      isCluster,
      vmType: type as 'qemu' | 'lxc',
      isTemplate: g.template === 1 || g.template === true,
      name,
      description,
      cpuInfo: cpuInfoVal,
      memoryInfo,
      systemInfo,
      disksInfo,
      networkInfo,
      otherHardwareInfo,
      optionsInfo,
      cloudInitConfig,
      nodeCapacity,
      pendingKeys,
    }
  }

  if (sel.type === 'pbs') {
    const pbsId = sel.id

    const [connR, statusR, datastoresR] = await Promise.all([
      fetch(`/api/v1/connections/${encodeURIComponent(pbsId)}`, { cache: 'no-store', signal }).catch(() => null),
      fetch(`/api/v1/pbs/${encodeURIComponent(pbsId)}/status`, { cache: 'no-store', signal }).catch(() => null),
      fetch(`/api/v1/pbs/${encodeURIComponent(pbsId)}/datastores`, { cache: 'no-store', signal }).catch(() => null),
    ])

    let connName = pbsId
    let statusData: any = null
    let datastoresData: any[] = []

    if (connR && connR.ok) {
      try {
        const json = await connR.json()
        connName = json?.name || json?.data?.name || pbsId
      } catch {}
    }

    if (statusR && statusR.ok) {
      try {
        const json = await statusR.json()
        statusData = json?.data || json
      } catch {}
    }

    if (datastoresR && datastoresR.ok) {
      try {
        const json = await datastoresR.json()
        datastoresData = json?.data || []
      } catch {}
    }

    let rrdData: any[] = []
    try {
      const rrdR = await fetch(`/api/v1/pbs/${encodeURIComponent(pbsId)}/rrd?timeframe=hour`, { cache: 'no-store', signal })
      if (rrdR.ok) {
        const json = await rrdR.json()
        rrdData = json?.data || []
      }
    } catch {}

    const totalSize = statusData?.totalSize || 0
    const totalUsed = statusData?.totalUsed || 0
    const usagePercent = totalSize > 0 ? Math.round((totalUsed / totalSize) * 100) : 0

    let totalBackups = 0
    let totalVms = 0
    let totalCts = 0

    for (const ds of datastoresData) {
      totalBackups += ds.backupCount || 0
      totalVms += ds.vmCount || 0
      totalCts += ds.ctCount || 0
    }

    return {
      kindLabel: 'PBS',
      title: connName,
      subtitle: statusData?.version ? `Proxmox Backup Server ${statusData.version}` : 'Proxmox Backup Server',
      breadcrumb: ['Infrastructure', 'Inventaire', 'PBS', connName],
      status: statusData ? 'ok' : 'crit',
      tags: [],
      kpis: [
        { label: 'Datastores', value: String(datastoresData.length) },
        { label: 'Backups', value: String(totalBackups) },
        { label: 'VMs', value: String(totalVms) },
        { label: 'CTs', value: String(totalCts) },
      ],
      metrics: {
        storage: { label: 'Storage', pct: usagePercent, used: totalUsed, max: totalSize },
      },
      properties: [],
      lastUpdated,
      pbsInfo: {
        version: statusData?.version,
        uptime: statusData?.uptime,
        cpuInfo: statusData?.cpuInfo,
        memory: statusData?.memory,
        load: statusData?.load,
        datastores: datastoresData,
        backups: [],
        stats: { total: totalBackups, vmCount: totalVms, ctCount: totalCts },
        rrdData,
      },
    }
  }

  if (sel.type === 'datastore') {
    const [pbsId, datastoreName] = sel.id.split(':')

    const [connR, datastoresR, backupsR] = await Promise.all([
      fetch(`/api/v1/connections/${encodeURIComponent(pbsId)}`, { cache: 'no-store', signal }).catch(() => null),
      fetch(`/api/v1/pbs/${encodeURIComponent(pbsId)}/datastores`, { cache: 'no-store', signal }).catch(() => null),
      fetch(`/api/v1/pbs/${encodeURIComponent(pbsId)}/backups?datastore=${encodeURIComponent(datastoreName)}&pageSize=5000`, { cache: 'no-store', signal }).catch(() => null),
    ])

    let connName = pbsId
    let datastoreData: any = null
    let backupsData: any = null

    if (connR && connR.ok) {
      try {
        const json = await connR.json()
        connName = json?.name || json?.data?.name || pbsId
      } catch {}
    }

    if (datastoresR && datastoresR.ok) {
      try {
        const json = await datastoresR.json()
        const datastores = json?.data || []
        datastoreData = datastores.find((ds: any) => ds.name === datastoreName) || null
      } catch {}
    }

    if (backupsR && backupsR.ok) {
      try {
        const json = await backupsR.json()
        backupsData = json?.data || null
      } catch {}
    }

    let rrdData: any[] = []
    try {
      const rrdR = await fetch(
        `/api/v1/pbs/${encodeURIComponent(pbsId)}/datastores/${encodeURIComponent(datastoreName)}/rrd?timeframe=hour`,
        { cache: 'no-store', signal }
      )
      if (rrdR.ok) {
        const json = await rrdR.json()
        rrdData = json?.data || []
      }
    } catch {}

    const total = datastoreData?.total || 0
    const used = datastoreData?.used || 0
    const usagePercent = total > 0 ? Math.round((used / total) * 100) : 0

    return {
      kindLabel: 'DATASTORE',
      title: datastoreName,
      subtitle: connName,
      breadcrumb: ['Infrastructure', 'Inventaire', 'PBS', connName, datastoreName],
      status: 'ok',
      tags: [],
      kpis: [
        { label: 'Backups', value: backupsData?.stats?.total || 0 },
        { label: 'VMs', value: backupsData?.stats?.vmCount || 0 },
        { label: 'CTs', value: backupsData?.stats?.ctCount || 0 },
        { label: 'Size', value: backupsData?.stats?.totalSizeFormatted || '0 B' },
      ],
      metrics: {
        storage: { label: 'Storage', pct: usagePercent, used, max: total },
      },
      properties: [],
      lastUpdated,
      datastoreInfo: {
        pbsId,
        pbsName: connName,
        name: datastoreName,
        path: datastoreData?.path || '',
        comment: datastoreData?.comment || '',
        total,
        used,
        available: datastoreData?.available || 0,
        usagePercent,
        gcStatus: datastoreData?.gcStatus,
        verifyStatus: datastoreData?.verifyStatus,
        backups: backupsData?.backups || [],
        stats: backupsData?.stats || {},
        pagination: backupsData?.pagination || {},
        rrdData,
      },
    }
  }

  // External hypervisor type category (VMware ESXi, XCP-ng)
  if (sel.type === 'ext-type') {
    const hypervisorType = sel.id // 'vmware' or 'xcpng'
    const label = hypervisorType === 'vmware' ? 'VMware ESXi' : hypervisorType === 'xcpng' ? 'XCP-ng' : hypervisorType === 'nutanix' ? 'Nutanix AHV' : hypervisorType === 'hyperv' ? 'Microsoft Hyper-V' : hypervisorType.toUpperCase()
    const apiPrefix = migrationSourceApiPrefix(hypervisorType)

    // Fetch all connections of this type
    const connsR = await fetch('/api/v1/connections', { cache: 'no-store', signal }).catch(() => null)
    const connsData = connsR?.ok ? await connsR.json().catch(() => ({})) : {}
    const allConns = (connsData?.data || []).filter((c: any) => c.type === hypervisorType)

    // Fetch VMs for each connection in parallel
    const hostsWithVms = await Promise.all(
      allConns.map(async (conn: any) => {
        try {
          const vmsR = await fetch(`/api/v1/${apiPrefix}/${encodeURIComponent(conn.id)}/vms`, { cache: 'no-store', signal })
          const vmsData = vmsR.ok ? await vmsR.json().catch(() => ({})) : {}
          return {
            connectionId: conn.id,
            connectionName: conn.name || conn.id,
            baseUrl: conn.baseUrl || '',
            vms: vmsData?.data?.vms || [],
          }
        } catch {
          return { connectionId: conn.id, connectionName: conn.name || conn.id, baseUrl: conn.baseUrl || '', vms: [] }
        }
      })
    )

    const allVms = hostsWithVms.flatMap(h => h.vms)
    const runningVms = allVms.filter((v: any) => v.status === 'running').length

    // Fetch migration history for all connections of this type
    const connIds = new Set(allConns.map((c: any) => c.id))
    const migsR = await fetch('/api/v1/migrations', { cache: 'no-store', signal }).catch(() => null)
    const migsData = migsR?.ok ? await migsR.json().catch(() => ({})) : {}
    const migrations = ((migsData?.data || []) as any[]).filter((j: any) => connIds.has(j.sourceConnectionId))
    // Counters over the whole history: the list above is the last 50 jobs only.
    const statsR = await fetch('/api/v1/migrations/stats', { cache: 'no-store', signal }).catch(() => null)
    const statsData = statsR?.ok ? await statsR.json().catch(() => ({})) : {}
    const migrationStats = sumMigrationStats(statsData?.data?.bySource, connIds as Set<string>)

    return {
      kindLabel: label.toUpperCase(),
      title: label,
      subtitle: `${allConns.length} host${allConns.length > 1 ? 's' : ''}`,
      breadcrumb: ['Infrastructure', 'Inventaire', label],
      status: 'ok' as Status,
      tags: [],
      kpis: [
        { label: 'Hosts', value: `${allConns.length}` },
        { label: 'VMs', value: `${allVms.length}` },
        { label: 'Running', value: `${runningVms}` },
        { label: 'Stopped', value: `${allVms.length - runningVms}` },
      ],
      properties: [],
      lastUpdated: new Date().toISOString(),
      extTypeInfo: {
        hypervisorType,
        label,
        hosts: hostsWithVms,
        migrations,
        migrationStats,
      },
    }
  }

  // External hypervisor host (VMware ESXi, Hyper-V, XCP-ng)
  if (sel.type === 'ext') {
    const connId = sel.id
    // First fetch the connection to know its type
    const connR = await fetch(`/api/v1/connections/${encodeURIComponent(connId)}`, { cache: 'no-store', signal })
    const connData = await connR.json().catch(() => ({}))
    const conn = connData?.data || connData || {}
    const apiPrefix = migrationSourceApiPrefix(conn.type)

    const [statusR, vmsR] = await Promise.all([
      fetch(`/api/v1/${apiPrefix}/${encodeURIComponent(connId)}/status`, { cache: 'no-store', signal }).catch(() => null),
      fetch(`/api/v1/${apiPrefix}/${encodeURIComponent(connId)}/vms`, { cache: 'no-store', signal }).catch(() => null),
    ])

    const statusData = statusR?.ok ? await statusR.json().catch(() => ({})) : {}
    const vmsData = vmsR?.ok ? await vmsR.json().catch(() => ({})) : {}

    const vms = vmsData?.data?.vms || []
    const runningVms = vms.filter((v: any) => v.status === 'running').length
    const version = statusData?.data?.version

    return {
      kindLabel: conn.type === 'vmware' ? 'VMWARE ESXI' : conn.type === 'nutanix' ? 'NUTANIX AHV' : conn.type?.toUpperCase() || 'HYPERVISOR',
      title: conn.name || connId,
      subtitle: version || conn.baseUrl || '',
      breadcrumb: ['Infrastructure', 'Inventaire', conn.name || connId],
      status: (statusData?.data?.status === 'online' ? 'ok' : 'crit') as Status,
      tags: [],
      kpis: [
        { label: 'VMs', value: `${vms.length}` },
        { label: 'Running', value: `${runningVms}` },
        { label: 'Stopped', value: `${vms.length - runningVms}` },
      ],
      properties: [
        ...(version ? [{ k: 'Version', v: version }] : []),
        { k: 'URL', v: conn.baseUrl || '' },
        ...(conn.insecureTLS ? [{ k: 'TLS', v: 'Insecure (self-signed)' }] : []),
      ],
      lastUpdated,
      esxiHostInfo: {
        connectionId: connId,
        connectionName: conn.name || connId,
        // vCenter is stored as type=vmware + subType=vcenter in the DB. The UI uses
        // hostType='vcenter' as the discriminator everywhere (e.g. enabling v2v code
        // paths, showing temp storage selector, hiding sshfs option), so promote
        // subType when present. Without this, vCenter behaves like a standalone ESXi
        // in the UI even though backend routes it through the v2v pipeline.
        hostType: (conn.type === 'vmware' && conn.subType === 'vcenter')
          ? 'vcenter'
          : (conn.type || 'vmware'),
        // Kept raw next to the promoted hostType: the migrate dialogs read it to
        // tell an XCP-ng pool reached over XAPI (warm capable) from one behind
        // Xen Orchestra (offline only).
        connSubType: conn.subType ?? null,
        baseUrl: conn.baseUrl || '',
        version,
        licenseFull: statusData?.data?.licenseFull ?? false,
        vms,
      },
    }
  }

  // External hypervisor VM detail
  if (sel.type === 'extvm') {
    const [connId, ...vmidParts] = sel.id.split(':')
    const vmid = vmidParts.join(':')

    // Determine API prefix from connection type
    const connTypeR = await fetch(`/api/v1/connections/${encodeURIComponent(connId)}`, { cache: 'no-store', signal }).catch(() => null)
    const connTypeData = connTypeR?.ok ? await connTypeR.json().catch(() => ({})) : {}
    // Same vCenter-disambiguation rule as in the host panel above (sel.type === 'ext'):
    // promote subType='vcenter' to hostType='vcenter' so all UI gates that key off
    // hostType behave consistently between the host dashboard and the per-VM panel.
    const rawConnType = connTypeData?.data?.type || connTypeData?.type || 'vmware'
    const rawConnSubType = connTypeData?.data?.subType || connTypeData?.subType
    const connType = (rawConnType === 'vmware' && rawConnSubType === 'vcenter') ? 'vcenter' : rawConnType
    const apiPrefix = migrationSourceApiPrefix(connType)

    const [vmR, statusR] = await Promise.all([
      fetch(`/api/v1/${apiPrefix}/${encodeURIComponent(connId)}/vms/${encodeURIComponent(vmid)}`, { cache: 'no-store', signal }),
      fetch(`/api/v1/${apiPrefix}/${encodeURIComponent(connId)}/status`, { cache: 'no-store', signal }).catch(() => null),
    ])
    const vmJson = await vmR.json().catch(() => ({}))
    const vm = vmJson?.data || {}
    const statusJson = statusR?.ok ? await statusR.json().catch(() => ({})) : {}
    vm.licenseFull = statusJson?.data?.licenseFull ?? false

    if (vmR.status === 404) {
      return {
        kindLabel: 'VM',
        title: vmid,
        subtitle: 'Not found',
        breadcrumb: ['Infrastructure', 'Inventaire', vmid],
        status: 'unknown' as Status,
        tags: [],
        kpis: [],
        properties: [],
        lastUpdated,
      }
    }

    const memGB = vm.memoryMB ? (vm.memoryMB / 1024).toFixed(1) : '0'
    const committedGB = vm.committed ? (vm.committed / 1073741824).toFixed(1) : '0'
    const provisionedGB = vm.provisioned ? (vm.provisioned / 1073741824).toFixed(1) : '0'

    return {
      kindLabel: connType === 'xcpng' ? 'XCP-NG VM' : connType === 'nutanix' ? 'NUTANIX VM' : connType === 'hyperv' ? 'HYPER-V VM' : 'VM',
      title: vm.name || vmid,
      subtitle: vm.guestOS || '',
      breadcrumb: ['Infrastructure', 'Inventaire', vm.connectionName || '', vm.name || vmid],
      status: (vm.status === 'running' ? 'ok' : vm.status === 'suspended' ? 'warn' : 'crit') as Status,
      vmRealStatus: vm.status,
      tags: [],
      kpis: [
        { label: 'CPU', value: `${vm.numCPU || 0} vCPU` },
        { label: 'RAM', value: `${memGB} GB` },
        { label: 'Storage', value: `${committedGB} GB used` },
        { label: 'Provisioned', value: `${provisionedGB} GB` },
      ],
      properties: [
        { k: 'Guest OS', v: vm.guestOS || 'N/A' },
        { k: 'Power State', v: vm.powerState || 'N/A' },
        { k: 'VMware Tools', v: vm.toolsStatus || 'N/A' },
        { k: 'Hardware Version', v: vm.vmxVersion || 'N/A' },
        { k: 'Firmware', v: (vm.firmware || 'bios').toUpperCase() },
        { k: 'UUID', v: vm.uuid || 'N/A' },
        ...(vm.ipAddress ? [{ k: 'IP Address', v: vm.ipAddress }] : []),
        ...(vm.hostName ? [{ k: 'Hostname', v: vm.hostName }] : []),
        ...(vm.bootTime ? [{ k: 'Boot Time', v: new Date(vm.bootTime).toLocaleString() }] : []),
        ...(vm.annotation ? [{ k: 'Notes', v: vm.annotation }] : []),
      ],
      lastUpdated,
      esxiVmInfo: { ...vm, hostType: connType, connSubType: rawConnSubType ?? null },
    }
  }

  // Storage item: id = connId:storageName or connId:storageName:node
  if (sel.type === 'storage') {
    const parts = sel.id.split(':')
    const connId = parts[0]
    const storageName = parts[1]
    const nodeHint = parts[2] || null // null for shared storages

    // Fetch connection info + storage details
    const [connR, storageR, nodesR] = await Promise.all([
      fetch(`/api/v1/connections/${encodeURIComponent(connId)}`, { cache: 'no-store', signal }).catch(() => null),
      fetch(`/api/v1/connections/${encodeURIComponent(connId)}/storage`, { cache: 'no-store', signal }).catch(() => null),
      fetch(`/api/v1/connections/${encodeURIComponent(connId)}/nodes`, { cache: 'no-store', signal }).catch(() => null),
    ])

    let connName = connId
    if (connR?.ok) {
      try {
        const json = await connR.json()
        connName = json?.name || json?.data?.name || connId
      } catch {}
    }

    let storageData: any = null
    if (storageR?.ok) {
      try {
        const json = await storageR.json()
        const storages = json?.data || []
        // Match by storage name (+ node for local storages)
        storageData = storages.find((s: any) =>
          s.storage === storageName && (nodeHint ? s.node === nodeHint : s.shared)
        ) || storages.find((s: any) => s.storage === storageName)
      } catch {}
    }

    // Determine a node to use for content listing
    let contentNode = nodeHint
    if (!contentNode && nodesR?.ok) {
      try {
        const json = await nodesR.json()
        const nodes = asArray<any>(safeJson(json))
        const onlineNode = nodes.find((n: any) => n.status === 'online')
        contentNode = onlineNode?.node || nodes[0]?.node || null
      } catch {}
    }

    // Fetch storage content (volumes, ISOs, etc.)
    let contentItems: any[] = []
    // A 403 means the user lacks storage.content (#920): flag it so the panel
    // says so instead of showing an empty storage.
    let contentDenied = false
    if (contentNode) {
      try {
        const contentR = await fetch(
          `/api/v1/connections/${encodeURIComponent(connId)}/nodes/${encodeURIComponent(contentNode)}/storage/${encodeURIComponent(storageName)}/content`,
          { cache: 'no-store', signal }
        )
        if (contentR.ok) {
          const json = await contentR.json()
          contentItems = json?.data || []
        } else if (contentR.status === 403) {
          contentDenied = true
        }
      } catch {}
    }

    const used = storageData?.used || 0
    const total = storageData?.total || 0
    const usedPct = storageData?.usedPct || (total > 0 ? Math.round((used / total) * 100) : 0)
    const storageType = storageData?.type || 'unknown'
    const shared = storageData?.shared || false
    const content = storageData?.content || []
    const enabled = storageData?.enabled !== false

    const typeLabels: Record<string, string> = {
      rbd: 'Ceph RBD', cephfs: 'CephFS', nfs: 'NFS', cifs: 'SMB/CIFS',
      zfspool: 'ZFS', zfs: 'ZFS over iSCSI', lvm: 'LVM', lvmthin: 'LVM-Thin',
      dir: 'Directory', iscsi: 'iSCSI', iscsidirect: 'iSCSI Direct',
      glusterfs: 'GlusterFS', pbs: 'Proxmox Backup Server',
    }

    return {
      kindLabel: 'STORAGE',
      title: storageName,
      subtitle: `${typeLabels[storageType] || storageType}${shared ? ' (shared)' : ''} — ${connName}`,
      breadcrumb: ['Infrastructure', 'Inventaire', 'Storage', connName, storageName],
      status: enabled ? 'ok' : 'warn',
      tags: content,
      kpis: [
        { label: 'Type', value: typeLabels[storageType] || storageType },
        { label: 'Shared', value: shared ? 'Yes' : 'No' },
        ...(contentNode && !shared ? [{ label: 'Node', value: contentNode }] : []),
        ...(storageData?.nodes?.length > 1 ? [{ label: 'Nodes', value: String(storageData.nodes.length) }] : []),
      ],
      metrics: total > 0 ? {
        storage: { label: 'Storage', pct: usedPct, used, max: total },
      } : undefined,
      properties: [
        ...(storageData?.path ? [{ k: 'Path', v: storageData.path }] : []),
        ...(storageData?.server ? [{ k: 'Server', v: storageData.server }] : []),
        ...(storageData?.pool ? [{ k: 'Pool', v: storageData.pool }] : []),
        ...(storageData?.monhost ? [{ k: 'Monitor Host', v: storageData.monhost }] : []),
        ...(storageData?.nodes ? [{ k: 'Available on', v: storageData.nodes.join(', ') }] : []),
        { k: 'Content types', v: content.join(', ') || 'none' },
      ],
      lastUpdated,
      storageInfo: {
        connId,
        connName,
        storage: storageName,
        node: contentNode || '',
        type: storageType,
        shared,
        content,
        enabled,
        status: enabled ? 'available' : 'disabled',
        used,
        total,
        usedPct,
        path: storageData?.path,
        server: storageData?.server,
        pool: storageData?.pool,
        monhost: storageData?.monhost,
        nodes: storageData?.nodes,
        contentItems,
        contentDenied,
      },
    }
  }

  return {
    kindLabel: 'UNKNOWN',
    title: sel.id,
    subtitle: '',
    breadcrumb: ['Infrastructure', 'Inventaire', sel.id],
    status: 'ok',
    tags: [],
    kpis: [],
    properties: [],
    lastUpdated,
  }
}
