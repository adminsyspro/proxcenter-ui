/**
 * What a template build reads and writes in the Proxmox config of its
 * copy (roadmap#285). No call is made here.
 *
 * The notes of the copy hold three lines of ours. The first is the mark: with the
 * name, it says that the VM under the VMID is the copy of this very build. The
 * clone sets it. The second says what `link_down` was on each network card before
 * the build cut it; it is written by the same change as the cards, so that one
 * is never there without the other. Only `link_down` is ever put back, never a
 * whole card: notes can be edited by people who may not choose a network. The third,
 * written with it, says whether the copy has a drive for cloud-init: a system is
 * looked at, and sealed, for a template that has one or not.
 */
import type { VdiTemplateBuild } from "@prisma/client"

import { CLOUD_INIT_RE } from "@/lib/proxmox/cdrom"
import { DATA_DISK_KEY_RE, guestVolumeOwnerVmid } from "@/lib/vdc/drives"

import type { WindowsState } from "./windowsGuest"

export type VmConfig = Record<string, unknown>

const MARK = "proxcenter-vdi-build"
const LINKS = "proxcenter-vdi-links"
const CLOUD_DRIVE = "proxcenter-vdi-cloud-drive"
const RESTORED = "restored"
/** Proxmox takes 8 KiB of notes: those of the source are cut before ours do not fit. */
const SOURCE_NOTES_CHARS = 4_000

const notesOf = (config: VmConfig) => String(config.description ?? "")
const linesOf = (notes: string) => notes.split(/\r?\n/)
/** Behind blanks too: the trim makes a line of ours of the first one. */
const without = (notes: string, ...keys: string[]) => linesOf(notes).filter(l => !keys.some(k => l.trim().startsWith(`${k}:`))).join("\n").trim()
const netKeys = (config: VmConfig) => Object.keys(config).filter(k => /^net\d+$/.test(k)).sort()
const isOn = (v: unknown) => v === 1 || v === "1"

/** The notes the copy is cloned with: those of its source and our mark, without the ones an earlier build left. */
export function copyNotes(buildId: string, sourceNotes: unknown): string {
  const notes = without(String(sourceNotes ?? ""), MARK, LINKS, CLOUD_DRIVE).slice(0, SOURCE_NOTES_CHARS)
  return [notes, `${MARK}: ${buildId}`].filter(Boolean).join("\n\n")
}

/** Does it carry the mark of this build, whatever its name is by now? */
export const hasBuildMark = (config: VmConfig, buildId: string) => linesOf(notesOf(config)).includes(`${MARK}: ${buildId}`)

/** Is it the copy of this build, by its name and its mark? */
export const isBuildCopy = (config: VmConfig, build: Pick<VdiTemplateBuild, "id" | "name">) =>
  config.name === build.name && hasBuildMark(config, build.id)

/**
 * Is it that of this build still? A finished one may have been renamed by hand since: its
 * mark is enough, on a template. A clone made by hand has the notes of its template, and
 * may have its number by now.
 */
export const belongsTo = (config: VmConfig, build: Pick<VdiTemplateBuild, "id" | "name" | "finishedAt">) =>
  build.finishedAt === null ? isBuildCopy(config, build) : Number(config.template) === 1 && hasBuildMark(config, build.id)

const optionOf = (card: string, name: string) => card.split(",").find(o => o.startsWith(`${name}=`))?.slice(name.length + 1)

/** The card with this `link_down`, or without any for null, all the rest as it is. */
function withLinkDown(card: string, value: string | null): string {
  const rest = card.split(",").filter(o => !o.startsWith("link_down="))
  return (value === null ? rest : [...rest, `link_down=${value}`]).join(",")
}

/** What each card had, `-` for nothing; `restored` once put back; null when nothing says. */
function linksOf(config: VmConfig): Map<string, string> | "restored" | null {
  const line = linesOf(notesOf(config)).find(l => l.startsWith(`${LINKS}:`))
  if (line === undefined) return null
  const text = line.slice(LINKS.length + 1).trim()
  if (text === RESTORED) return RESTORED
  return new Map(text.split(/\s+/).filter(p => /^net\d+=[-01]$/.test(p)).map(p => p.split("=") as [string, string]))
}

const notesWithLinks = (config: VmConfig, links: string) => `${without(notesOf(config), LINKS)}\n${LINKS}: ${links}`.trim()

/** Has it a drive for cloud-init, which every clone gets one of its own of? In any slot: an administrator chooses it. */
export const hasCloudDrive = (config: VmConfig): boolean =>
  Object.entries(config).some(([k, v]) => DATA_DISK_KEY_RE.test(k) && CLOUD_INIT_RE.test(String(v).split(",")[0]))

const cloudDriveLine = (config: VmConfig) => linesOf(notesOf(config)).find(l => l.startsWith(`${CLOUD_DRIVE}:`))
const cloudDriveNote = (config: VmConfig) => `${CLOUD_DRIVE}: ${hasCloudDrive(config) ? "yes" : "no"}`

/** Did the copy get a drive for cloud-init, or lose it, since it was cut from its network? Not when nothing says. */
export function cloudDriveChanged(config: VmConfig): boolean {
  const line = cloudDriveLine(config)
  return line !== undefined && line.trim() !== cloudDriveNote(config)
}

/** So that a change made on another config than the one that was read is refused. */
const sameConfig = (config: VmConfig): Record<string, string> => (config.digest ? { digest: String(config.digest) } : {})

/**
 * The change that cuts every card of the copy from its network, or null when
 * they all are and what they were is known, as is its drive for cloud-init. The
 * copy does not start with its node either, nor is it protected against its own
 * deletion.
 */
export function cutCards(config: VmConfig): Record<string, string> | null {
  const cards = netKeys(config)
  const known = linksOf(config)
  const links = known instanceof Map ? known : new Map<string, string>()
  const gone = ["onboot", "protection"].filter(k => isOn(config[k]))
  const done = known instanceof Map && cloudDriveLine(config) !== undefined && gone.length === 0 && cards.every(k => links.has(k) && optionOf(String(config[k]), "link_down") === "1")
  if (done) return null
  const change: Record<string, string> = sameConfig(config)
  for (const k of cards) {
    const card = String(config[k])
    if (!links.has(k)) links.set(k, optionOf(card, "link_down") ?? "-")
    change[k] = withLinkDown(card, "1")
  }
  change.description = notesWithLinks(config, [...links].map(([k, v]) => `${k}=${v}`).join(" "))
  if (cloudDriveLine(config) === undefined) change.description += `\n${cloudDriveNote(config)}`
  if (gone.length > 0) change.delete = gone.join(",")
  return change
}

/** The change that gives the cards back what they had; `restored` when it was made; null when nobody can tell. */
export function restoreCards(config: VmConfig): Record<string, string> | "restored" | null {
  const links = linksOf(config)
  if (!(links instanceof Map)) return links
  const change = sameConfig(config)
  for (const k of netKeys(config)) {
    const was = links.get(k)
    if (was === undefined) return null
    change[k] = withLinkDown(String(config[k]), was === "-" ? null : was)
  }
  change.description = notesWithLinks(config, RESTORED)
  return change
}

/** The volume of each disk, as `storage:name`. */
const disksOf = (config: VmConfig) =>
  Object.entries(config)
    .filter(([k, v]) => /^(scsi|virtio|ide|sata|efidisk|tpmstate)\d+$/.test(k) && !/,media=cdrom/.test(String(v)))
    .map(([, v]) => String(v).split(",")[0])

/** Every disk was made a base one, which is what Proxmox does last to a template. */
export const allDisksAreBase = (config: VmConfig) => disksOf(config).every(volume => /[:/]base-\d+-/.test(volume))

/** Is one of its disks named after another VM? All those of a full clone are its own. A name that tells no owner is no reason. */
export const hasForeignDisk = (config: VmConfig, vmid: number): boolean =>
  disksOf(config).some(volume => {
    const owner = guestVolumeOwnerVmid(volume.slice(volume.indexOf(":") + 1))
    return owner !== null && owner !== String(vmid)
  })

/** `agent` is a bare flag (`1`) or a list of options (`enabled=1,...`). */
export function agentEnabled(raw: unknown): boolean {
  const value = String(raw ?? "")
  return (optionOf(value, "enabled") ?? value.split(",")[0]) === "1"
}

const OLDEST_CLIENT = 10240
const OLDEST_SERVER = 17763

const isServer = (edition: string) => /^server/i.test(edition)

/** What the list of the preparations calls it: one word of ours, never what the guest answered. */
export const windowsSystem = ({ edition }: { edition: string }) => (isServer(edition) ? "windows_server" : "windows")

/** As people call it. */
export function windowsName({ edition, build }: { edition: string; build: number }): string {
  if (!isServer(edition)) return build >= 22_000 ? "Windows 11" : "Windows 10"
  const year = ([[26_100, 2025], [20_348, 2022], [OLDEST_SERVER, 2019]] as const).find(([oldest]) => build >= oldest)?.[1]
  return year ? `Windows Server ${year}` : "Windows Server"
}

/** Why no template is made of this Windows, or null. A server's build says nothing against a client's: 2016 is 14393. */
export function windowsRefusal(state: Extract<WindowsState, { status: "ready" }>): string | null {
  if (state.build < (isServer(state.edition) ? OLDEST_SERVER : OLDEST_CLIENT)) return "build_unsupported_windows"
  // Core, CoreN, CoreSingleLanguage, CoreCountrySpecific: they take no RDP.
  if (/^core/i.test(state.edition)) return "build_home_edition"
  if (state.domainJoined) return "build_domain_joined"
  return state.bitlocker ? "build_bitlocker" : null
}
