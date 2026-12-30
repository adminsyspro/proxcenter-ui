/**
 * A template built from a VM, Windows or Linux (roadmap#285): a full copy of the
 * VM is started without network, sealed (what its clones must not share is taken
 * out of it: by Sysprep, or by the scripts of linuxSealScripts.ts), and made a
 * template. One step per pass of the reconciler, under its lease and through its
 * queue:
 *
 * - `copy`: the clone, asked for by the request that made the build
 *   (templateBuildStart.ts), is waited for, however long it takes. Then every
 *   card of the copy is cut from its network, and the build waits for its turn:
 *   one at a time on a connection past this step, for a small cluster has
 *   little memory;
 * - `boot`: started, unless its config reaches its host (hostAccess.ts), then
 *   asked what system it is. One that cannot make a template ends the build;
 * - `sysprep`: the seal is started, once the system said that it neither failed
 *   nor ended already: an answer may have been lost, with this process or not;
 * - `wait_off`: the seal is at work. It leaves the copy on, for its system to say
 *   that it is sealed: a VM that is off says nothing. One that restarted
 *   meanwhile is not sealed any more: the build ends once a Linux said twice that
 *   it knows of no seal, or on the time limit;
 * - `stop`: the system said it is sealed, and is shut down, by itself and never by
 *   force. The end of that very shutdown is the only way to a template: a copy
 *   that is off for any other reason is none. The start whose seal was proven is
 *   written down before it is asked for: should its answer be lost, only the first
 *   shutdown that our own account asked for after that start is taken for it, and
 *   none once the copy restarted;
 * - `convert`: the cards are put back as they were, and the copy becomes a
 *   template. One that someone made a template of, with its cards still cut or
 *   after it ran again, is none of ours;
 * - `done`, `error` (the copy is stopped and kept) and `deleting` (the copy is
 *   destroyed, then the row goes).
 *
 * What is asked of the system itself is behind `BuildGuest` (templateBuildGuest.ts).
 *
 * The source VM is only read, and cloned: nothing here knows its VMID but to
 * name it in the audit.
 *
 * A VMID may change hands. Everything done to the copy is done right after
 * Proxmox itself said that the VM under its VMID has the name and the mark of
 * this build (templateBuildCopy.ts). No answer is no proof: the build waits.
 * Every change of the row is conditional on its step, so a deletion wins.
 *
 * A build that failed is in `error` once its copy is off. Until Proxmox stopped
 * it, the build stays in its step with its error, and keeps its turn.
 *
 * The follow-up runs as the provider: a tenant whose vDC is gone must still get
 * its copy stopped and destroyed. Only the clone runs as the tenant.
 */
import type { Prisma, VdiTemplateBuild } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"
import { DEFAULT_TENANT_ID } from "@/lib/tenant/constants"

import { AGENT_SILENT, type Done } from "./guestAgent"
import { reachesHost } from "./hostAccess"
import type { GuestOs, LinuxSource } from "./linuxGuest"
import { holdLease, holdsLease, LeaseLost, message, safeAudit, schedule, type Pass } from "./reconcilerPass"
import { askOnce, mayEnd, MIN_LOOKS, noteLook, questionOpen, stepMemory, sweepSteps, type StepMemory } from "./stepLooks"
import { allDisksAreBase, belongsTo, cloudDriveChanged, cutCards, hasForeignDisk, restoreCards, type VmConfig } from "./templateBuildCopy"
import { buildGuest, NOT_STARTED, type BuildGuest, type SealState } from "./templateBuildGuest"
import { dropBuild, isNumberUsed } from "./templateDrop"
import { configChange, together } from "./templateSettings"
import type { SysprepState } from "./windowsGuest"

/** Whose connection a call goes through. */
export type VmOwner = { connectionId: string; tenantId: string }
export type BuildVm = { vmid: number; node: string; name: string }
/** The VM under a VMID as Proxmox has it now; `config` is what a running VM runs with, and what a stopped one starts with. */
export type CopyOnPve = { node: string; status: string; config: VmConfig }
export type TaskState = { running: true } | { running: false; exitstatus: string }

/** The calls of a build. They throw when Proxmox did not answer. */
export interface TemplateBuildDeps {
  /** Null when Proxmox does not know the task (any more). */
  taskState: (owner: VmOwner, upid: string) => Promise<TaskState | null>
  stopTask: (owner: VmOwner, upid: string) => Promise<void>
  /** Null only when Proxmox answered that there is no such VM. */
  copyOnPve: (owner: VmOwner, vmid: number) => Promise<CopyOnPve | null>
  changeCopy: (owner: VmOwner, vm: BuildVm, change: Record<string, string>) => Promise<void>
  /** The task, without waiting for it; empty when Proxmox gave none. */
  convertCopy: (owner: VmOwner, vm: BuildVm) => Promise<string>
  /** Does a clone of this VM run on its node? Any clone of it: one whose task was not recorded cannot be told from another. */
  cloneRuns: (owner: VmOwner, source: { node: string; vmid: number }) => Promise<boolean>
  /** Asks the system to shut down, never forced; the task, without waiting for it. */
  shutdownCopy: (owner: VmOwner, vm: BuildVm) => Promise<string>
  /** The task that last started the VM on its node, or started it again; null when there is none. */
  lastStart: (owner: VmOwner, vm: BuildVm) => Promise<string | null>
  /**
   * Since that task: did the VM start again, and which was the first shutdown that our own account asked for?
   * Of a task that starts no VM, nothing is known: as if it had started again.
   */
  sinceStart: (owner: VmOwner, vm: BuildVm, start: string) => Promise<{ restarted: boolean; shutdown: string | null }>
  /** The last shutdown of the VM on its node since it was last started there, whoever asked for it; null when there is none. */
  lastShutdown: (owner: VmOwner, vm: BuildVm) => Promise<string | null>
  /** Did this node start or reset the VM from then on? `time` is the node's own, in seconds, as its tasks have it. */
  startedFrom: (owner: VmOwner, node: string, vmid: number, time: number) => Promise<boolean>
  /** Does the clone still work on the config of the copy after its task (addresses, QoS)? */
  provisioning: (connectionId: string, vmid: number) => boolean
  startSysprep: (owner: VmOwner, vm: BuildVm, adminPassword: string) => Promise<Done>
  sysprepState: (owner: VmOwner, vm: BuildVm) => Promise<SysprepState>
  /** Which system the agent of the copy says it runs. */
  guestOs: (owner: VmOwner, vm: BuildVm) => Promise<GuestOs>
  linuxSource: (owner: VmOwner, vm: BuildVm, cloudDrive: boolean) => Promise<LinuxSource>
  startLinuxSeal: (owner: VmOwner, vm: BuildVm, cloudDrive: boolean) => Promise<Done>
  linuxSealState: (owner: VmOwner, vm: BuildVm) => Promise<SealState>
  /** Best effort, once the copy became a template, or is gone. */
  templateMade: (owner: VmOwner) => Promise<void>
  copyGone: (owner: VmOwner, vmid: number) => Promise<void>
}

/** From the turn of the copy to a system that says what it is. */
const BOOT_LIMIT_MS = 15 * 60_000
/** Longer than the unit that cleans a Linux may take (`RuntimeMaxSec`, linuxSealScripts.ts), and to stop: it says itself why it failed. */
const SEAL_LIMIT_MS = 30 * 60_000
/** Every shutdown that is allowed may take its 5 min (templateBuildPve.ts). */
const STOP_LIMIT_MS = 20 * 60_000
const CONVERT_LIMIT_MS = 5 * 60_000
/** A copy that Proxmox does not show is given this long: the request that asks for it may still be under way. */
const COPY_GRACE_MS = 5 * 60_000
/** Without a single answer about the copy, whatever the step. */
const UNREACHABLE_LIMIT_MS = 2 * 60 * 60_000
const MAX_STARTS = 3
const MAX_SHUTDOWNS = 3

/** The steps of a build whose copy is on, or about to be. */
const PAST_COPY = ["boot", "sysprep", "wait_off", "stop", "convert"]

/** The tasks a deletion does not wait for. */
const STOPPABLE_TASK = /:(qmclone|qmshutdown):/
const CONVERT_TASK = /:qmtemplate:/
/** The node of a task, and when it started by the clock of that node, in hexadecimal seconds. */
const TASK_START = /^UPID:([^\s:]+):[0-9A-F]+:[0-9A-F]+:([0-9A-F]+):/i
/** The tasks a build asks for and waits for. */
const OWN_TASK = /:(qmclone|qmshutdown|qmtemplate):/
/**
 * In `upid` when the copy was asked to shut down and the task is not known: the
 * task of the start whose seal was proven, or this when Proxmox knew of none, and
 * in a row of an older version.
 */
const START_UNKNOWN = ""
const shutdownUnknown = (b: VdiTemplateBuild) => b.upid !== null && !OWN_TASK.test(b.upid)

export interface BuildMemory extends StepMemory {
  /** Why the last answer was not enough. */
  detail?: string
  /** When Proxmox last answered. */
  answeredAt?: number
  /** Questions in a row that Proxmox answered with: no copy of ours there. */
  missing?: number
  /** Looks in a row at a copy that a clone left locked. */
  locked?: number
  failedStarts?: number
  /** Looks in a row at a system that knows of no seal, though one was started in it. */
  forgotten?: number
  /** How many times the copy was asked to shut down, or did not say right before that it is sealed. */
  shutdowns?: number
  /** Over the limit, and asked once more. */
  lastAsked?: boolean
}

type Answer =
  /** `underway`: Proxmox is at it, and will say how it ended. No limit then. */
  | { kind: "waiting"; detail?: string; underway?: boolean }
  /** Proxmox answered: no copy of ours under the VMID. */
  | { kind: "missing" }
  /** A clone that does not run any more left its lock on the VM under the VMID, ours or not. */
  | { kind: "locked" }
  | { kind: "failed"; code: string; detail?: string; system?: string }
  /** `system`: what the copy said it is, when this step is where it does. */
  | { kind: "next"; step: string; system?: string; systemName?: string }
  | { kind: "write"; what: "cut" | "start" | "shutdown" | "convert" | "destroy" | "stop_task" }
  | { kind: "converted" }
  /** The task of a shutdown whose answer was lost. */
  | { kind: "found"; upid: string }
  | { kind: "gone"; foreign: boolean }

const waiting: Answer = { kind: "waiting" }
const underway: Answer = { kind: "waiting", underway: true }
const interrupted: Extract<Answer, { kind: "failed" }> = { kind: "failed", code: "build_interrupted" }
/** It was sealed for clones that have such a drive, or for clones that have none. */
const driveChanged: Answer = { ...interrupted, detail: "cloud_drive_changed" }

/** Proxmox answered: the VM under the VMID is not the copy, or is not in the state the write needs. */
class NotOurs extends Error {}
/** Proxmox did not say what is under the VMID: nothing was tried. */
class NotAsked extends Error {}

const ownerOf = (b: VdiTemplateBuild): VmOwner => ({ connectionId: b.connectionId, tenantId: DEFAULT_TENANT_ID })
const label = (b: VdiTemplateBuild) => `template build ${b.id} (VMID ${b.vmid})`
const since = (pass: Pass, at: Date) => pass.deps.now().getTime() - at.getTime()

const memoryOf = (pass: Pass, b: VdiTemplateBuild): BuildMemory => stepMemory(pass.memory.builds, b.id, `${b.step} ${b.stepAt.getTime()}`, pass.deps.now().getTime())

/** The copy, as Proxmox has it right now. `cloning`: locked by a clone, which has its name and its mark from its first disk on. */
type Seen =
  | { ours: true; there: true; cloning: boolean; vm: BuildVm; status: string; config: VmConfig }
  | { ours: false; there: boolean; cloning: boolean }

async function look(pass: Pass, b: VdiTemplateBuild): Promise<Seen> {
  const nothing: Seen = { ours: false, there: false, cloning: false }
  if (b.vmid === null) return nothing
  const found = await pass.deps.builds.copyOnPve(ownerOf(b), b.vmid).catch(e => { throw new NotAsked(message(e)) })
  if (!found) return nothing
  const cloning = found.config.lock === "clone"
  if (!belongsTo(found.config, b)) return { ours: false, there: true, cloning }
  return { ours: true, there: true, cloning, vm: { vmid: b.vmid, node: found.node, name: String(found.config.name) }, status: found.status, config: found.config }
}

/**
 * The copy, right before something is done to it: proven ours, behind the lease,
 * and only while the build is in the step this pass found it in. Null when it
 * left that step: it was deleted, most likely.
 */
async function forWrite(pass: Pass, b: VdiTemplateBuild): Promise<Extract<Seen, { ours: true }> | null> {
  const seen = await look(pass, b)
  if (seen.ours === false) throw new NotOurs("no copy of this build under the VMID")
  await holdLease(pass)
  const still = await prisma.vdiTemplateBuild.count({ where: { id: b.id, step: b.step } })
  return still === 1 ? seen : null
}

/** Write `data` if the build is still in the step this pass found it in. */
async function advance(b: VdiTemplateBuild, data: Prisma.VdiTemplateBuildUncheckedUpdateManyInput): Promise<boolean> {
  const { count } = await prisma.vdiTemplateBuild.updateMany({ where: { id: b.id, step: b.step }, data })
  if (count === 1) Object.assign(b, data)
  return count === 1
}

const isTemplate = (config: VmConfig) => Number(config.template) === 1

/** How a task of ours ended; null while nothing says: Proxmox does not know it, or none was recorded. */
const taskOf = (pass: Pass, b: VdiTemplateBuild) => (b.upid && OWN_TASK.test(b.upid) ? pass.deps.builds.taskState(ownerOf(b), b.upid) : Promise.resolve(null))
const succeeded = (exitstatus: string) => /^(OK$|WARNINGS)/.test(exitstatus)

/**
 * A VM locked by a clone, while the task that was recorded does not run: the
 * clone was killed, and nothing will take the lock away. Without a recorded
 * task, only once no clone of the source runs.
 */
async function lockedCopy(pass: Pass, b: VdiTemplateBuild): Promise<Answer> {
  if (b.upid) return { kind: "locked" }
  if (since(pass, b.createdAt) < COPY_GRACE_MS) return underway
  return (await pass.deps.builds.cloneRuns(ownerOf(b), { node: b.sourceNode, vmid: b.sourceVmid })) ? underway : { kind: "locked" }
}

/**
 * Did the copy run again since the task in `upid`, its shutdown or its
 * conversion? Its setup starts then: it is not sealed any more. Both times are
 * those of one node, so no clock is compared with another. A copy that is not on
 * that node any more was moved by someone, and what it did is not known.
 */
async function ranAgain(pass: Pass, b: VdiTemplateBuild, vm: BuildVm): Promise<boolean> {
  const task = TASK_START.exec(b.upid ?? "")
  return task?.[1] !== vm.node || pass.deps.builds.startedFrom(ownerOf(b), vm.node, vm.vmid, Number.parseInt(task[2], 16))
}

async function copying(pass: Pass, b: VdiTemplateBuild): Promise<Answer> {
  const task = await taskOf(pass, b)
  if (task?.running) return underway
  if (task?.running === false && !succeeded(task.exitstatus)) {
    console.error(`[vdi-reconciler] ${label(b)}, the clone task failed:`, task.exitstatus)
    return { kind: "failed", code: "build_copy_failed" }
  }
  const seen = await look(pass, b)
  if (seen.cloning) return lockedCopy(pass, b)
  if (seen.ours === false) return { kind: "missing" }
  if (seen.config.lock || pass.deps.builds.provisioning(b.connectionId, seen.vm.vmid)) return underway
  return beforeFirstStart(b, seen.config) ? { kind: "write", what: "cut" } : { kind: "next", step: "boot" }
}

/** What to write in the copy before it runs at all: its cards are cut, and it has the size asked for. Null when that is done. */
function beforeFirstStart(b: VdiTemplateBuild, config: VmConfig): Record<string, string> | null {
  const cut = cutCards(config)
  const size = b.step === "copy" ? configChange(config, b) : {}
  if (Object.keys(size).length === 0) return cut
  return together(cut ?? (config.digest ? { digest: String(config.digest) } : {}), size)
}

/** The system of the finished versions of its template, when one of them said it. */
async function systemOfOthers(b: VdiTemplateBuild): Promise<string | null> {
  const other = await prisma.vdiTemplateBuild.findFirst({ where: { templateId: b.templateId, id: { not: b.id }, step: "done", system: { not: null } }, select: { system: true } })
  return other?.system ?? null
}

/** Does it have what is not its own? What it would share with its source is in use by the source. */
const reachesOut = ({ vm, config }: Extract<Seen, { ours: true }>) => reachesHost(config) || hasForeignDisk(config, vm.vmid)

/** Why the copy must not run at all, by its row and its config. */
const mustNotRun = (pass: Pass, b: VdiTemplateBuild, copy: Extract<Seen, { ours: true }>): string | undefined =>
  buildGuest(pass.deps, b).refused ?? (reachesOut(copy) ? "build_host_access" : undefined)

async function booting(pass: Pass, b: VdiTemplateBuild): Promise<Answer> {
  const seen = await look(pass, b)
  if (seen.ours === false) return { kind: "missing" }
  // On or off.
  const code = mustNotRun(pass, b, seen)
  if (code) return { kind: "failed", code }
  if (cloudDriveChanged(seen.config)) return driveChanged
  if (cutCards(seen.config)) return { kind: "write", what: "cut" }
  if (seen.status !== "running") return { kind: "write", what: "start" }
  const state = await buildGuest(pass.deps, b).look(ownerOf(b), seen.vm, seen.config)
  if (state.status === "pending") return { kind: "waiting", detail: state.detail }
  if (state.status === "refused") return { kind: "failed", code: state.code, detail: state.detail, system: state.system }
  // Its pools go from one version to another: a server is no desktop.
  const others = state.system ? await systemOfOthers(b) : null
  if (others && others !== state.system) return { kind: "failed", code: "build_other_system", system: state.system }
  return { kind: "next", step: "sysprep", system: state.system, systemName: state.systemName }
}

/** Never started again to find out what it is: a sealed system would start its setup. */
const stopped: Answer = { kind: "failed", code: "build_stopped" }
const notSealed = (guest: BuildGuest, detail: string): Answer => ({ kind: "failed", code: guest.failureCode(detail), detail: detail || undefined })

/** It said twice in a row that it knows of no seal: it restarted since, and will never say more. */
function notSealedYet(pass: Pass, b: VdiTemplateBuild, detail?: string): Answer {
  const mem = memoryOf(pass, b)
  mem.forgotten = detail === NOT_STARTED ? (mem.forgotten ?? 0) + 1 : 0
  return mem.forgotten >= 2 ? { ...interrupted, detail } : { kind: "waiting", detail }
}

async function sealing(pass: Pass, b: VdiTemplateBuild): Promise<Answer> {
  const seen = await look(pass, b)
  if (seen.ours === false) return { kind: "missing" }
  if (seen.status !== "running") return stopped
  if (cutCards(seen.config)) return { kind: "write", what: "cut" }
  const guest = buildGuest(pass.deps, b)
  // It may have been started already, and have ended: started again, it would only hide how. Pending when it never was.
  const state = await guest.sealState(ownerOf(b), seen.vm)
  if (state.status === "failed") return notSealed(guest, state.detail)
  if (state.status === "sealed") return { kind: "next", step: "wait_off" }
  const target = await forWrite(pass, b)
  if (!target) return waiting
  if (cloudDriveChanged(target.config)) return driveChanged
  const done = await guest.startSeal(ownerOf(b), target.vm, target.config)
  // Silent, it may have started: the next pass looks. One that runs already answers yes.
  if (done.ok === false) return done.detail === AGENT_SILENT ? waiting : notSealed(guest, done.detail)
  return { kind: "next", step: "wait_off" }
}

async function beingSealed(pass: Pass, b: VdiTemplateBuild): Promise<Answer> {
  const seen = await look(pass, b)
  if (seen.ours === false) return { kind: "missing" }
  if (seen.status !== "running") return stopped
  if (cloudDriveChanged(seen.config)) return driveChanged
  if (cutCards(seen.config)) return { kind: "write", what: "cut" }
  const guest = buildGuest(pass.deps, b)
  const state = await guest.sealState(ownerOf(b), seen.vm)
  if (state.status === "sealed") return { kind: "next", step: "stop" }
  return state.status === "failed" ? notSealed(guest, state.detail) : notSealedYet(pass, b, state.detail)
}

async function stopping(pass: Pass, b: VdiTemplateBuild): Promise<Answer> {
  const task = await taskOf(pass, b)
  if (task?.running) return underway
  const seen = await look(pass, b)
  if (seen.ours === false) return { kind: "missing" }
  // Whether it ran in between is for `convert` to look at, right before the conversion.
  if (task?.exitstatus === "OK") return seen.status === "stopped" ? { kind: "next", step: "convert" } : interrupted
  if (shutdownUnknown(b) && b.upid !== START_UNKNOWN) {
    const { restarted, shutdown } = await pass.deps.builds.sinceStart(ownerOf(b), seen.vm, b.upid!)
    if (restarted) return interrupted
    if (shutdown) return { kind: "found", upid: shutdown }
  }
  // Off, but not by a shutdown that ended well: a crash may have cut its last writes.
  // Off after one of ours that failed is that failure, not a node that crashed.
  if (seen.status !== "running") return task ? { kind: "failed", code: "build_stop_failed" } : stopped
  if (cloudDriveChanged(seen.config)) return driveChanged
  if (cutCards(seen.config)) return { kind: "write", what: "cut" }
  if ((memoryOf(pass, b).shutdowns ?? 0) >= MAX_SHUTDOWNS) return { kind: "failed", code: "build_stop_failed" }
  // Someone may have restarted it from its own screen, which no task tells.
  const state = await buildGuest(pass.deps, b).sealState(ownerOf(b), seen.vm)
  if (state.status === "failed") return { ...interrupted, detail: state.detail || undefined }
  return state.status === "sealed" ? { kind: "write", what: "shutdown" } : notSealedYet(pass, b, state.detail)
}

async function converting(pass: Pass, b: VdiTemplateBuild): Promise<Answer> {
  // Until the conversion has one, the task is still the shutdown: `ranAgain` needs it.
  const task = CONVERT_TASK.test(b.upid ?? "") ? await taskOf(pass, b) : null
  if (task?.running) return underway
  if (task?.running === false && !succeeded(task.exitstatus)) {
    console.error(`[vdi-reconciler] ${label(b)}, the conversion task failed:`, task.exitstatus)
    return { kind: "failed", code: "build_convert_failed" }
  }
  const seen = await look(pass, b)
  if (seen.ours === false) return { kind: "missing" }
  // Every clone would have it.
  if (reachesOut(seen)) return { kind: "failed", code: "build_host_access" }
  const template = isTemplate(seen.config)
  if (template && task) return { kind: "converted" }
  // Proxmox says so before the disks are done: without the end of the task, they are looked at.
  if (template && !allDisksAreBase(seen.config)) return waiting
  if (cloudDriveChanged(seen.config)) return driveChanged
  const cards = restoreCards(seen.config)
  if (seen.status !== "stopped" || cards === null || await ranAgain(pass, b, seen.vm)) return interrupted
  if (!template) return { kind: "write", what: "convert" }
  // Ours, its answer lost, or that of someone: the cards come back before ours.
  return cards === "restored" ? { kind: "converted" } : interrupted
}

async function deleting(pass: Pass, b: VdiTemplateBuild): Promise<Answer> {
  const task = await taskOf(pass, b)
  if (task?.running) return STOPPABLE_TASK.test(b.upid!) ? { kind: "write", what: "stop_task" } : waiting
  const seen = await look(pass, b)
  // Before anything else, marked or not: Proxmox destroys no locked VM, and without the row nobody would know of it.
  if (seen.cloning) return lockedCopy(pass, b)
  if (seen.ours === true && shutdownUnknown(b)) {
    // It holds the VM, whoever asked for it: nothing else can be done to it before it ends.
    const upid = await pass.deps.builds.lastShutdown(ownerOf(b), seen.vm)
    if (upid) return { kind: "found", upid }
  }
  if (seen.ours === true) return { kind: "write", what: "destroy" }
  // A clone nobody recorded the task of may be about to start: its VM would stay.
  if (!b.upid && !seen.there && since(pass, b.createdAt) < COPY_GRACE_MS) return waiting
  return { kind: "gone", foreign: seen.there }
}

const QUESTIONS: Record<string, (pass: Pass, b: VdiTemplateBuild) => Promise<Answer>> = {
  copy: copying, boot: booting, sysprep: sealing, wait_off: beingSealed, stop: stopping, convert: converting, deleting,
}

/** The builds that hold a VMID, those in error included. */
export const loadBuilds = () => prisma.vdiTemplateBuild.findMany({ where: { step: { not: "done" } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })

/**
 * One question about every build in a step, all at once, and what the answers
 * change. The writes go through the queue of the pass, but for the start of
 * the seal, which the agent is asked for.
 */
export async function runBuildSteps(pass: Pass, builds: VdiTemplateBuild[]) {
  const live = builds.filter(b => QUESTIONS[b.step])
  sweepSteps(pass.memory.builds, new Set(live.map(b => b.id)))
  if (live.length === 0) return
  const connections = new Set((await prisma.connection.findMany({ where: { id: { in: live.map(b => b.connectionId) } }, select: { id: true } })).map(c => c.id))
  const vdcs = new Set((await prisma.vdc.findMany({ where: { id: { in: live.flatMap(b => b.vdcId ?? []) } }, select: { id: true } })).map(v => v.id))

  // The oldest first: they take their turn in this order.
  const busy = new Set(live.filter(b => PAST_COPY.includes(b.step)).map(b => b.connectionId))
  const reads = live.map(async (b): Promise<() => Promise<void>> => {
    // Nothing can be asked about it any more, and its copy cannot be reached.
    if (!connections.has(b.connectionId)) return () => (b.step === "deleting" ? forget(pass, b, "unreachable") : recordFailure(pass, b, b.error ?? "build_connection_gone", b.errorDetail ?? undefined))
    // It failed already, but its copy could not be stopped.
    if (b.error && b.step !== "deleting") return async () => fail(pass, b, b.error!, b.errorDetail ?? undefined)
    if (b.vdcId && !vdcs.has(b.vdcId) && b.step !== "deleting") return async () => fail(pass, b, "build_vdc_gone")
    const mem = memoryOf(pass, b)
    noteLook(mem, pass.deps.now().getTime())
    const answer = await askOnce(mem, () => pass.deps.now().getTime(), () => QUESTIONS[b.step](pass, b), e => {
      if (!(e instanceof LeaseLost)) console.error(`[vdi-reconciler] ${label(b)}, no answer in ${b.step}:`, message(e))
    })
    return () => answered(pass, b, answer, busy)
  })
  for (const [i, apply] of (await Promise.all(reads)).entries()) {
    if (!(await holdsLease(pass))) return
    const b = live[i]
    try {
      await apply()
    } catch (e) {
      console.error(`[vdi-reconciler] ${label(b)} could not be advanced:`, message(e))
    }
  }
}

/** `busy`: the connections that have a build past its copy. */
async function answered(pass: Pass, b: VdiTemplateBuild, r: Answer | null, busy: Set<string>) {
  const mem = memoryOf(pass, b)
  const now = pass.deps.now().getTime()
  if (r === null) return unanswered(pass, b, mem)
  mem.answeredAt = now
  mem.missing = r.kind === "missing" ? (mem.missing ?? 0) + 1 : 0
  mem.locked = r.kind === "locked" ? (mem.locked ?? 0) + 1 : 0
  if (r.kind === "locked") return mem.locked >= MIN_LOOKS ? leftLocked(pass, b) : undefined
  if (r.kind === "waiting" || r.kind === "missing") return notYet(pass, b, mem, r)
  if (r.kind === "failed") return fail(pass, b, r.code, r.detail, r.system)
  if (r.kind === "next") return goOn(pass, b, r, busy)
  if (r.kind === "converted") return finish(pass, b)
  if (r.kind === "found") return void (await advance(b, { upid: r.upid }))
  if (r.kind === "gone") return forget(pass, b, r.foreign ? "not_ours" : "gone")
  // A write that is refused again and again ends on the limit of its step, like an answer that is not enough.
  if (b.step !== "deleting" && b.step !== "copy" && overLimit(pass, b, mem)) return fail(pass, b, limitCode(pass, b), mem.detail)
  WRITES[r.what](pass, b)
}

const limitCode = (pass: Pass, b: VdiTemplateBuild) => ({ boot: "build_timeout", stop: "build_stop_failed", convert: "build_convert_failed" })[b.step] ?? buildGuest(pass.deps, b).timeoutCode
const LIMITS: Record<string, number> = { boot: BOOT_LIMIT_MS, sysprep: SEAL_LIMIT_MS, wait_off: SEAL_LIMIT_MS, stop: STOP_LIMIT_MS, convert: CONVERT_LIMIT_MS }
const overLimit = (pass: Pass, b: VdiTemplateBuild, mem: BuildMemory) => mayEnd(mem, since(pass, b.stepAt) >= (LIMITS[b.step] ?? Infinity), pass.deps.now().getTime())

/** The administrator has to unlock it. A deletion goes on by itself once that is done. */
async function leftLocked(pass: Pass, b: VdiTemplateBuild) {
  if (b.step !== "deleting") return recordFailure(pass, b, "build_locked_copy")
  if (b.error === "build_locked_copy") return
  console.error(`[vdi-reconciler] ${label(b)} not destroyed: a clone that was killed left the VM locked`)
  await advance(b, { error: "build_locked_copy", errorDetail: null })
}

/** Proxmox said nothing, which proves nothing: only after a very long time does the build end, its copy left as it is. */
async function unanswered(pass: Pass, b: VdiTemplateBuild, mem: BuildMemory) {
  if (questionOpen(mem) || b.step === "deleting") return
  // Hours when nobody asked are not hours without an answer.
  const silentSince = Math.max(mem.answeredAt ?? 0, mem.since)
  if (pass.deps.now().getTime() - silentSince >= UNREACHABLE_LIMIT_MS) await recordFailure(pass, b, "build_unreachable")
}

/** The step is not over: keeps why, and ends it on its limit. */
async function notYet(pass: Pass, b: VdiTemplateBuild, mem: BuildMemory, r: Extract<Answer, { kind: "waiting" | "missing" }>) {
  if (b.step === "deleting") return
  if (r.kind === "missing") {
    // Seen on several passes, like a desktop whose VM is gone.
    if (mem.missing! < MIN_LOOKS || since(pass, b.stepAt) < (b.step === "copy" ? COPY_GRACE_MS : 0)) return
    return recordFailure(pass, b, b.step === "copy" ? "build_copy_failed" : "build_copy_missing")
  }
  if (r.underway) return
  // An agent that is silent for once does not erase what it said before.
  if (r.detail) mem.detail = r.detail
  if (!overLimit(pass, b, mem)) return
  // A lost answer and a seal still at work look the same: it is asked once more before the build ends without a reason.
  if ((b.step === "sysprep" || b.step === "wait_off") && !mem.lastAsked) {
    mem.lastAsked = true
    return
  }
  fail(pass, b, limitCode(pass, b), mem.detail)
}

async function goOn(pass: Pass, b: VdiTemplateBuild, { step, system, systemName }: Extract<Answer, { kind: "next" }>, busy: Set<string>) {
  if (step === "boot" && busy.has(b.connectionId)) return
  if (!(await advance(b, { step, stepAt: pass.deps.now(), ...(system && { system }), ...(systemName && { systemName }), ...(step === "boot" && { upid: null }) }))) return
  if (step === "boot") {
    busy.add(b.connectionId)
    WRITES.start(pass, b)
  }
}

const WRITES: Record<Extract<Answer, { kind: "write" }>["what"], (pass: Pass, b: VdiTemplateBuild) => void> = {
  cut: (pass, b) => write(pass, b, "cut from its network", async () => {
    const copy = await forWrite(pass, b)
    const change = copy && beforeFirstStart(b, copy.config)
    if (change) await pass.deps.builds.changeCopy(ownerOf(b), copy.vm, change)
  }),

  start: (pass, b) => write(pass, b, "started", async () => {
    const copy = await forWrite(pass, b)
    if (!copy || copy.status === "running") return
    // Beside its source, it would have the same name and the same address.
    if (cutCards(copy.config)) throw new NotOurs("the copy is connected to a network")
    // The next look ends the build. Its source passed the same check, but may have been changed before the clone read it.
    const code = mustNotRun(pass, b, copy)
    if (code) throw new NotOurs(`the copy must not run: ${code}`)
    await pass.deps.startDesktop(ownerOf(b), copy.vm)
  }, async e => {
    const mem = memoryOf(pass, b)
    mem.failedStarts = (mem.failedStarts ?? 0) + 1
    if (mem.failedStarts >= MAX_STARTS && !(e instanceof NotOurs)) fail(pass, b, "build_boot_failed")
  }),

  shutdown: (pass, b) => {
    let asked = false
    write(pass, b, "shut down", async () => {
      // The queue tries again after a connection that dropped: this one may have been taken.
      if (asked) return
      const seen = await look(pass, b)
      if (seen.ours === false) throw new NotOurs("no copy of this build under the VMID")
      if (seen.status !== "running" || cloudDriveChanged(seen.config)) return
      // Read before the last look at the seal, which is then that of this very start.
      const start = await pass.deps.builds.lastStart(ownerOf(b), seen.vm)
      // The queue may have been long: read again, right before the call.
      const mem = memoryOf(pass, b)
      const state = await buildGuest(pass.deps, b).sealState(ownerOf(b), seen.vm)
      // A guest that says it is sealed, then holds this question open, would hold up every pass: it is asked as often as it is shut down.
      if (state.status === "pending") mem.shutdowns = (mem.shutdowns ?? 0) + 1
      if (state.status !== "sealed") return
      const copy = await forWrite(pass, b)
      // Written first: without it, a copy found off could not tell a shutdown whose answer was lost from a crash.
      if (copy?.status !== "running" || !(await advance(b, { upid: start ?? START_UNKNOWN }))) return
      asked = true
      mem.shutdowns = (mem.shutdowns ?? 0) + 1
      const upid = await pass.deps.builds.shutdownCopy(ownerOf(b), copy.vm)
      // Started again since that look: the start stays written down, and the next pass ends the build.
      if (upid && (await pass.deps.builds.lastStart(ownerOf(b), copy.vm)) === start) await advance(b, { upid })
    })
  },

  convert: (pass, b) => {
    let upid = ""
    write(pass, b, "converted", async () => {
      // The next look says why when it is not.
      const fit = (c: Awaited<ReturnType<typeof forWrite>>) => c !== null && c.status === "stopped" && !isTemplate(c.config) && !cloudDriveChanged(c.config) && !reachesOut(c)
      const copy = await forWrite(pass, b)
      if (!copy || !fit(copy)) return
      const change = restoreCards(copy.config)
      if (change === null) return
      if (change !== "restored") {
        await pass.deps.builds.changeCopy(ownerOf(b), copy.vm, change)
        if (!fit(await forWrite(pass, b))) return
      }
      upid = await pass.deps.builds.convertCopy(ownerOf(b), copy.vm)
    }, undefined, async () => { if (upid) await advance(b, { upid }) })
  },

  // The task is ours by its id. Of a clone, Proxmox removes what it had copied.
  stop_task: (pass, b) => write(pass, b, "stopped being copied or shut down", async () => {
    await holdLease(pass)
    await pass.deps.builds.stopTask(ownerOf(b), b.upid!)
  }),

  destroy: (pass, b) => {
    let gone = false
    let used = false
    write(pass, b, "destroyed", async () => {
      const copy = await forWrite(pass, b)
      if (!copy) return
      used = await isUsedTemplate(b, copy.config)
      if (used) return
      if (Number(copy.config.protection) === 1) {
        await pass.deps.builds.changeCopy(ownerOf(b), copy.vm, { delete: "protection", ...(copy.config.digest ? { digest: String(copy.config.digest) } : {}) })
      }
      await pass.deps.destroyDesktop(ownerOf(b), copy.vm)
      // The row is what is left to find the VM by: it only goes with it.
      gone = !(await look(pass, b)).there
    }, async e => {
      // The next look says what became of it.
      if (e instanceof NotOurs) return
      // A template that Proxmox keeps, for clones we know nothing of, serves again.
      await advance(b, b.finishedAt ? { step: "done", stepAt: pass.deps.now(), error: "template_delete_refused", errorDetail: null } : { error: "destroy_failed", errorDetail: null })
    },
    async () => {
      if (gone) await forget(pass, b, "destroyed")
      // Back to a build that failed: the template must not go by itself on the day its pool does.
      if (used) await advance(b, { step: b.finishedAt ? "done" : "error", stepAt: pass.deps.now(), error: "template_in_use", errorDetail: null })
    })
  },
}

/** Is the copy a template that a pool clones, or that a desktop was cloned from? Of any tenant. */
export const isUsedTemplate = async (b: VdiTemplateBuild, config: VmConfig): Promise<boolean> =>
  isTemplate(config) && belongsTo(config, b) && b.vmid !== null && isNumberUsed(b.connectionId, b.vmid)

/** Through the queue of the pass. `refused` is for an answer of Proxmox, not for a lost lease nor for one that did not answer. */
function write(pass: Pass, b: VdiTemplateBuild, what: string, run: () => Promise<void>, refused?: (e: unknown) => Promise<void>, done?: () => Promise<void>) {
  schedule(pass, {
    node: b.node,
    about: b.id,
    run,
    done: async r => {
      if (r.status === "fulfilled") return done?.()
      if (r.reason instanceof LeaseLost) return
      console.error(`[vdi-reconciler] ${label(b)} not ${what}:`, message(r.reason))
      if (!(r.reason instanceof NotAsked)) await refused?.(r.reason)
    },
  })
}

const auditOf = (b: VdiTemplateBuild, phase: string) => ({
  action: "vdi.template.build" as const, category: "vdi" as const, resourceType: "vdi_template_build", resourceId: b.id, resourceName: b.name, tenantId: b.tenantId,
  details: { phase, connectionId: b.connectionId, sourceVmid: b.sourceVmid, vmid: b.vmid },
})

async function finish(pass: Pass, b: VdiTemplateBuild) {
  if (!(await advance(b, { step: "done", stepAt: pass.deps.now(), finishedAt: pass.deps.now(), upid: null, error: null, errorDetail: null }))) return
  await pass.deps.builds.templateMade(ownerOf(b)).catch(() => undefined)
  await safeAudit(pass, auditOf(b, "done"))
}

/**
 * The copy is stopped, and cut from its network again if `convert` had given it
 * back, then the build is in error. Until that is done, the failure is only
 * written down, and every pass tries again.
 */
function fail(pass: Pass, b: VdiTemplateBuild, code: string, detail?: string, system?: string) {
  schedule(pass, {
    node: b.node,
    about: b.id,
    run: async () => {
      let copy = await forWrite(pass, b)
      if (copy?.status === "running") {
        await pass.deps.stopDesktop(ownerOf(b), copy.vm)
        copy = await forWrite(pass, b)
      }
      // A template that someone made of it runs no more, and a pool may clone it already.
      if (!copy || isTemplate(copy.config) || restoreCards(copy.config) !== "restored") return
      const change = cutCards(copy.config)
      if (change) await pass.deps.builds.changeCopy(ownerOf(b), copy.vm, change)
    },
    done: async r => {
      if (r.status === "rejected" && !(r.reason instanceof NotOurs)) {
        if (r.reason instanceof LeaseLost) return
        console.error(`[vdi-reconciler] ${label(b)}, not stopped nor cut from its network after ${code}:`, message(r.reason))
        await advance(b, { error: code, errorDetail: detail ?? null, ...(system && { system }) })
        return
      }
      await recordFailure(pass, b, code, detail, system)
    },
  })
}

async function recordFailure(pass: Pass, b: VdiTemplateBuild, code: string, detail?: string, system?: string) {
  const { step } = b
  if (!(await advance(b, { step: "error", stepAt: pass.deps.now(), error: code, errorDetail: detail ?? null, ...(system && { system }) }))) return
  pass.report.failed++
  console.error(`[vdi-reconciler] ${label(b)} failed in ${step}: ${code}`)
  const entry = auditOf(b, "failed")
  await safeAudit(pass, { ...entry, status: "failure", errorMessage: code, details: { ...entry.details, step, ...(detail && { detail }) } })
}

/** What became of the copy, as far as Proxmox showed it. */
type Fate = "destroyed" | "gone" | "not_ours" | "unreachable"

/** Nothing of ours is left under the VMID, or nothing can be reached: the row goes. */
async function forget(pass: Pass, b: VdiTemplateBuild, vm: Fate) {
  if (!(await dropBuild({ id: b.id, step: "deleting" }))) return
  if (vm === "unreachable") console.warn(`[vdi-reconciler] ${label(b)} forgotten: its connection was deleted, its copy may still be on the cluster`)
  else if (vm === "not_ours") console.warn(`[vdi-reconciler] ${label(b)} forgotten: the VM under this VMID is not its copy, and was left alone`)
  else if (b.vmid !== null) await pass.deps.builds.copyGone(ownerOf(b), b.vmid).catch(() => undefined)
  if (vm === "destroyed") pass.report.destroyed++
  await safeAudit(pass, {
    action: "vdi.template.build_delete", category: "vdi", resourceType: "vdi_template_build", resourceId: b.id, resourceName: b.name, tenantId: b.tenantId,
    details: { connectionId: b.connectionId, vmid: b.vmid, vm, vmGone: vm === "gone" },
  })
}
