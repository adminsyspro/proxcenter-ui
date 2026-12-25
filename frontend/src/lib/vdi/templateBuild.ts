/**
 * A Windows template built from a VM (roadmap#285): a full copy of the VM is
 * started without network, generalised with Sysprep, and made a template. One
 * step per pass of the reconciler, under its lease and through its queue:
 *
 * - `copy`: the clone, asked for by the request that made the build
 *   (templateBuildStart.ts), is waited for, however long it takes. Then every
 *   card of the copy is cut from its network, and the build waits for its turn:
 *   one at a time on a connection past this step, for a small cluster has
 *   little memory;
 * - `boot`: started, then asked what Windows it is. A Windows that cannot make a
 *   template ends the build;
 * - `sysprep`: Sysprep is started. A start whose answer was lost is looked at
 *   before it is asked for again;
 * - `wait_off`: Sysprep turns Windows off once it is done;
 * - `convert`: the cards are put back as they were, and the copy becomes a
 *   template;
 * - `done`, `error` (the copy is stopped and kept) and `deleting` (the copy is
 *   destroyed, then the row goes).
 *
 * The source VM is only read, and cloned: nothing here knows its VMID but to
 * name it in the audit.
 *
 * A VMID may change hands. Everything done to the copy is done right after
 * Proxmox itself said that the VM under its VMID has the name and the mark of
 * this build (templateBuildCopy.ts). No answer is no proof: the build waits.
 * Every change of the row is conditional on its step, so a deletion wins.
 *
 * The follow-up runs as the provider: a tenant whose vDC is gone must still get
 * its copy stopped and destroyed. Only the clone runs as the tenant.
 */
import type { Prisma, VdiTemplateBuild } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"
import { DEFAULT_TENANT_ID } from "@/lib/tenant/constants"

import { holdLease, holdsLease, LeaseLost, message, safeAudit, schedule, type Pass } from "./reconcilerPass"
import { askOnce, mayEnd, MIN_LOOKS, noteLook, questionOpen, stepMemory, sweepSteps, type StepMemory } from "./stepLooks"
import { allDisksAreBase, cutCards, isBuildCopy, restoreCards, windowsRefusal, type VmConfig } from "./templateBuildCopy"
import { newWindowsPassword } from "./windowsAccount"
import { AGENT_SILENT, type Done } from "./windowsGuest"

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
  /** Did Proxmox stop or reset the VM since then? Windows turning itself off is no task. */
  stoppedByHand: (owner: VmOwner, vm: BuildVm, since: Date) => Promise<boolean>
  /** Does the clone still work on the config of the copy after its task (addresses, QoS)? */
  provisioning: (connectionId: string, vmid: number) => boolean
  startSysprep: (owner: VmOwner, vm: BuildVm, adminPassword: string) => Promise<Done>
  sysprepFailure: (owner: VmOwner, vm: BuildVm) => Promise<string | null>
  /** Best effort, once the copy became a template, or is gone. */
  templateMade: (owner: VmOwner) => Promise<void>
  copyGone: (owner: VmOwner, vmid: number) => Promise<void>
}

/** From the turn of the copy to a Windows that says what it is. */
const BOOT_LIMIT_MS = 15 * 60_000
const SYSPREP_LIMIT_MS = 30 * 60_000
const CONVERT_LIMIT_MS = 5 * 60_000
/** A copy that Proxmox does not show is given this long: the request that asks for it may still be under way. */
const COPY_GRACE_MS = 5 * 60_000
/** Without a single answer about the copy, whatever the step. */
const UNREACHABLE_LIMIT_MS = 2 * 60 * 60_000
/** Clocks differ a little, and the step is written after the call it follows. */
const CLOCK_MARGIN_MS = 30_000
const MAX_STARTS = 3

/** The steps of a build whose copy is on, or about to be. */
const PAST_COPY = ["boot", "sysprep", "wait_off", "convert"]
/** Windows' rearm count is used up: no retry helps, nor does another copy. */
const REARM_LIMIT = /SLReArmWindows[\s\S]*0xc004d307/i
/** The built-in administrator, as Windows may call it: not to be found in its password. */
const ADMINISTRATORS = ["administrator", "administrateur", "administrador"]

const CLONE_TASK = /:qmclone:/

export interface BuildMemory extends StepMemory {
  /** Why the last answer was not enough. */
  detail?: string
  /** When Proxmox last answered. */
  answeredAt?: number
  /** Questions in a row that Proxmox answered with: no copy of ours there. */
  missing?: number
  failedStarts?: number
  /** This process brought the build to `sysprep`, and asked for nothing yet. */
  untouched?: boolean
  /** Over the limit, and asked once more. */
  lastAsked?: boolean
}

type Answer =
  /** `underway`: Proxmox is at it, and will say how it ended. No limit then. */
  | { kind: "waiting"; detail?: string; underway?: boolean }
  /** Proxmox answered: no copy of ours under the VMID. */
  | { kind: "missing" }
  | { kind: "failed"; code: string; detail?: string }
  | { kind: "next"; step: string }
  | { kind: "write"; what: "cut" | "start" | "convert" | "destroy" | "stop_task" }
  | { kind: "converted" }
  | { kind: "gone"; foreign: boolean }

const waiting: Answer = { kind: "waiting" }
const underway: Answer = { kind: "waiting", underway: true }

/** Proxmox answered: the VM under the VMID is not the copy, or is not in the state the write needs. */
class NotOurs extends Error {}
/** Proxmox did not say what is under the VMID: nothing was tried. */
class NotAsked extends Error {}

const ownerOf = (b: VdiTemplateBuild): VmOwner => ({ connectionId: b.connectionId, tenantId: DEFAULT_TENANT_ID })
const label = (b: VdiTemplateBuild) => `template build ${b.id} (VMID ${b.vmid})`
const since = (pass: Pass, at: Date) => pass.deps.now().getTime() - at.getTime()

const memoryOf = (pass: Pass, b: VdiTemplateBuild): BuildMemory => stepMemory(pass.memory.builds, b.id, `${b.step} ${b.stepAt.getTime()}`, pass.deps.now().getTime())

/** The copy, as Proxmox has it right now. */
type Seen = { ours: true; vm: BuildVm; status: string; config: VmConfig } | { ours: false; there: boolean; locked: boolean }

async function look(pass: Pass, b: VdiTemplateBuild): Promise<Seen> {
  if (b.vmid === null) return { ours: false, there: false, locked: false }
  const found = await pass.deps.builds.copyOnPve(ownerOf(b), b.vmid).catch(e => { throw new NotAsked(message(e)) })
  if (!found) return { ours: false, there: false, locked: false }
  if (!isBuildCopy(found.config, b)) return { ours: false, there: true, locked: !!found.config.lock }
  return { ours: true, vm: { vmid: b.vmid, node: found.node, name: b.name }, status: found.status, config: found.config }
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

/** How a task of ours ended; null while nothing says: Proxmox does not know it, or none was recorded. */
const taskOf = (pass: Pass, b: VdiTemplateBuild) => (b.upid ? pass.deps.builds.taskState(ownerOf(b), b.upid) : Promise.resolve(null))
const succeeded = (exitstatus: string) => /^(OK$|WARNINGS)/.test(exitstatus)

async function copying(pass: Pass, b: VdiTemplateBuild): Promise<Answer> {
  const task = await taskOf(pass, b)
  if (task?.running) return underway
  if (task?.running === false && !succeeded(task.exitstatus)) {
    console.error(`[vdi-reconciler] ${label(b)}, the clone task failed:`, task.exitstatus)
    return { kind: "failed", code: "build_copy_failed" }
  }
  const seen = await look(pass, b)
  // A clone under way has neither its name nor its mark yet, only a lock.
  if (seen.ours === false) return seen.locked && !b.upid ? underway : { kind: "missing" }
  if (seen.config.lock || pass.deps.builds.provisioning(b.connectionId, seen.vm.vmid)) return underway
  return cutCards(seen.config) ? { kind: "write", what: "cut" } : { kind: "next", step: "boot" }
}

async function booting(pass: Pass, b: VdiTemplateBuild): Promise<Answer> {
  const seen = await look(pass, b)
  if (seen.ours === false) return { kind: "missing" }
  if (cutCards(seen.config)) return { kind: "write", what: "cut" }
  if (seen.status !== "running") return { kind: "write", what: "start" }
  const state = await pass.deps.windowsState(ownerOf(b), seen.vm)
  if (state.status === "pending") return { kind: "waiting", detail: state.detail }
  const code = state.status === "not_windows" ? "build_not_windows" : windowsRefusal(state)
  return code ? { kind: "failed", code } : { kind: "next", step: "sysprep" }
}

/** A copy that is off, in a step where only Sysprep may turn it off. */
async function wentOff(pass: Pass, b: VdiTemplateBuild, vm: BuildVm): Promise<Answer> {
  // Never started again to find out: a sealed Windows would start its setup.
  if (memoryOf(pass, b).untouched || await pass.deps.builds.stoppedByHand(ownerOf(b), vm, new Date(b.stepAt.getTime() - CLOCK_MARGIN_MS))) return { kind: "failed", code: "build_interrupted" }
  return { kind: "next", step: b.step === "sysprep" ? "wait_off" : "convert" }
}

async function sysprepLog(pass: Pass, b: VdiTemplateBuild, vm: BuildVm): Promise<Answer> {
  const log = await pass.deps.builds.sysprepFailure(ownerOf(b), vm)
  return log === null ? waiting : { kind: "failed", code: REARM_LIMIT.test(log) ? "build_sysprep_limit" : "build_sysprep_failed", detail: log }
}

async function sealing(pass: Pass, b: VdiTemplateBuild): Promise<Answer> {
  const mem = memoryOf(pass, b)
  const seen = await look(pass, b)
  if (seen.ours === false) return { kind: "missing" }
  if (seen.status !== "running") return wentOff(pass, b, seen.vm)
  if (cutCards(seen.config)) return { kind: "write", what: "cut" }
  // One that was asked for may have started, and failed: started again, it would only hide why.
  if (!mem.untouched) {
    const failure = await sysprepLog(pass, b, seen.vm)
    if (failure.kind === "failed") return failure
  }
  const target = await forWrite(pass, b)
  if (!target) return waiting
  mem.untouched = false
  const done = await pass.deps.builds.startSysprep(ownerOf(b), target.vm, newWindowsPassword(ADMINISTRATORS, ""))
  if (done.ok) return { kind: "next", step: "wait_off" }
  // It may have started: the next pass looks. One that runs already answers yes.
  if (done.ok === false && done.detail === AGENT_SILENT) return waiting
  return { kind: "failed", code: "build_sysprep_failed", detail: done.ok === false ? done.detail : undefined }
}

async function turningOff(pass: Pass, b: VdiTemplateBuild): Promise<Answer> {
  const seen = await look(pass, b)
  if (seen.ours === false) return { kind: "missing" }
  if (seen.status !== "running") return wentOff(pass, b, seen.vm)
  return cutCards(seen.config) ? { kind: "write", what: "cut" } : sysprepLog(pass, b, seen.vm)
}

async function converting(pass: Pass, b: VdiTemplateBuild): Promise<Answer> {
  const task = await taskOf(pass, b)
  if (task?.running) return underway
  if (task?.running === false && !succeeded(task.exitstatus)) {
    console.error(`[vdi-reconciler] ${label(b)}, the conversion task failed:`, task.exitstatus)
    return { kind: "failed", code: "build_convert_failed" }
  }
  const seen = await look(pass, b)
  if (seen.ours === false) return { kind: "missing" }
  // Proxmox says so before the disks are done: without the end of the task, they are looked at.
  if (Number(seen.config.template) === 1) return task || allDisksAreBase(seen.config) ? { kind: "converted" } : waiting
  // Started since it was sealed: its setup has run, it is no template any more.
  if (seen.status !== "stopped" || restoreCards(seen.config) === null) return { kind: "failed", code: "build_interrupted" }
  return { kind: "write", what: "convert" }
}

async function deleting(pass: Pass, b: VdiTemplateBuild): Promise<Answer> {
  const task = await taskOf(pass, b)
  if (task?.running) return CLONE_TASK.test(b.upid!) ? { kind: "write", what: "stop_task" } : waiting
  const seen = await look(pass, b)
  if (seen.ours === true) return { kind: "write", what: "destroy" }
  // A clone nobody recorded the task of may be under way, or about to be: its VM would stay.
  if (!b.upid && (seen.locked || (!seen.there && since(pass, b.createdAt) < COPY_GRACE_MS))) return waiting
  return { kind: "gone", foreign: seen.there }
}

const QUESTIONS: Record<string, (pass: Pass, b: VdiTemplateBuild) => Promise<Answer>> = {
  copy: copying, boot: booting, sysprep: sealing, wait_off: turningOff, convert: converting, deleting,
}

/** The builds that hold a VMID, those in error included. */
export const loadBuilds = () => prisma.vdiTemplateBuild.findMany({ where: { step: { not: "done" } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] })

/**
 * One question about every build in a step, all at once, and what the answers
 * change. The writes go through the queue of the pass, but for Sysprep's start,
 * which the agent is asked for.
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
    if (!connections.has(b.connectionId)) return () => (b.step === "deleting" ? forget(pass, b, { reachable: false }) : recordFailure(pass, b, "build_connection_gone"))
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
  if (r.kind === "waiting" || r.kind === "missing") return notYet(pass, b, mem, r)
  if (r.kind === "failed") return fail(pass, b, r.code, r.detail)
  if (r.kind === "next") return goOn(pass, b, r.step, busy)
  if (r.kind === "converted") return finish(pass, b)
  if (r.kind === "gone") return forget(pass, b, { reachable: true, foreign: r.foreign })
  // A write that is refused again and again ends on the limit of its step, like an answer that is not enough.
  if (b.step !== "deleting" && b.step !== "copy" && overLimit(pass, b, mem)) return fail(pass, b, limitCode(b), mem.detail)
  WRITES[r.what](pass, b)
}

const limitCode = (b: VdiTemplateBuild) => ({ boot: "build_timeout", convert: "build_convert_failed" })[b.step] ?? "build_sysprep_failed"
const LIMITS: Record<string, number> = { boot: BOOT_LIMIT_MS, sysprep: SYSPREP_LIMIT_MS, wait_off: SYSPREP_LIMIT_MS, convert: CONVERT_LIMIT_MS }
const overLimit = (pass: Pass, b: VdiTemplateBuild, mem: BuildMemory) => mayEnd(mem, since(pass, b.stepAt) >= (LIMITS[b.step] ?? Infinity), pass.deps.now().getTime())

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
  // A lost answer and a Sysprep still at work look the same: it is asked once more before the build ends without a reason.
  if (b.step !== "boot" && b.step !== "convert" && !mem.lastAsked) {
    mem.lastAsked = true
    return
  }
  fail(pass, b, limitCode(b), mem.detail)
}

async function goOn(pass: Pass, b: VdiTemplateBuild, step: string, busy: Set<string>) {
  if (step === "boot" && busy.has(b.connectionId)) return
  if (!(await advance(b, { step, stepAt: pass.deps.now(), ...(step === "boot" && { upid: null }) }))) return
  if (step === "sysprep") memoryOf(pass, b).untouched = true
  if (step === "boot") {
    busy.add(b.connectionId)
    WRITES.start(pass, b)
  }
}

const WRITES: Record<Extract<Answer, { kind: "write" }>["what"], (pass: Pass, b: VdiTemplateBuild) => void> = {
  cut: (pass, b) => write(pass, b, "cut from its network", async () => {
    const copy = await forWrite(pass, b)
    const change = copy && cutCards(copy.config)
    if (change) await pass.deps.builds.changeCopy(ownerOf(b), copy.vm, change)
  }),

  start: (pass, b) => write(pass, b, "started", async () => {
    const copy = await forWrite(pass, b)
    if (!copy || copy.status === "running") return
    // Beside its source, it would have the same name and the same address.
    if (cutCards(copy.config)) throw new NotOurs("the copy is connected to a network")
    await pass.deps.startDesktop(ownerOf(b), copy.vm)
  }, async e => {
    const mem = memoryOf(pass, b)
    mem.failedStarts = (mem.failedStarts ?? 0) + 1
    if (mem.failedStarts >= MAX_STARTS && !(e instanceof NotOurs)) fail(pass, b, "build_boot_failed")
  }),

  convert: (pass, b) => {
    let upid = ""
    write(pass, b, "converted", async () => {
      const copy = await forWrite(pass, b)
      if (!copy || copy.status !== "stopped" || Number(copy.config.template) === 1) return
      const change = restoreCards(copy.config)
      if (change === null) return
      if (change !== "restored") {
        await pass.deps.builds.changeCopy(ownerOf(b), copy.vm, change)
        if (!(await forWrite(pass, b))) return
      }
      upid = await pass.deps.builds.convertCopy(ownerOf(b), copy.vm)
    }, undefined, async () => { if (upid) await advance(b, { upid }) })
  },

  // The task is ours by its id: Proxmox removes what it had copied when it stops.
  stop_task: (pass, b) => write(pass, b, "stopped being copied", async () => {
    await holdLease(pass)
    await pass.deps.builds.stopTask(ownerOf(b), b.upid!)
  }),

  destroy: (pass, b) => {
    let gone = false
    write(pass, b, "destroyed", async () => {
      const copy = await forWrite(pass, b)
      if (!copy) return
      if (Number(copy.config.protection) === 1) {
        await pass.deps.builds.changeCopy(ownerOf(b), copy.vm, { delete: "protection", ...(copy.config.digest ? { digest: String(copy.config.digest) } : {}) })
      }
      await pass.deps.destroyDesktop(ownerOf(b), copy.vm)
      // The row is what is left to find the VM by: it only goes with it.
      gone = !(await look(pass, b)).ours
    }, async () => { await prisma.vdiTemplateBuild.updateMany({ where: { id: b.id, step: "deleting" }, data: { error: "destroy_failed", errorDetail: null } }) },
    async () => { if (gone) await forget(pass, b, { reachable: true, destroyed: true }) })
  },
}

/** Through the queue of the pass. `refused` is for an answer of Proxmox, not for a lost lease nor for one that did not answer. */
function write(pass: Pass, b: VdiTemplateBuild, what: string, run: () => Promise<void>, refused?: (e: unknown) => Promise<void>, done?: () => Promise<void>) {
  schedule(pass, {
    node: b.node,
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
  if (!(await advance(b, { step: "done", stepAt: pass.deps.now(), upid: null, error: null, errorDetail: null }))) return
  await pass.deps.builds.templateMade(ownerOf(b)).catch(() => undefined)
  await safeAudit(pass, auditOf(b, "done"))
}

/** The copy is stopped, then the build is in error. Proxmox did not answer, or the lease is lost: the next pass finds the same failure. */
function fail(pass: Pass, b: VdiTemplateBuild, code: string, detail?: string) {
  schedule(pass, {
    node: b.node,
    run: async () => {
      const copy = await forWrite(pass, b)
      if (copy?.status === "running") await pass.deps.stopDesktop(ownerOf(b), copy.vm)
    },
    done: async r => {
      if (r.status === "rejected") {
        if (r.reason instanceof LeaseLost || r.reason instanceof NotAsked) return
        if (!(r.reason instanceof NotOurs)) console.error(`[vdi-reconciler] ${label(b)}, stop after ${code} failed:`, message(r.reason))
      }
      await recordFailure(pass, b, code, detail)
    },
  })
}

async function recordFailure(pass: Pass, b: VdiTemplateBuild, code: string, detail?: string) {
  const { step } = b
  if (!(await advance(b, { step: "error", stepAt: pass.deps.now(), error: code, errorDetail: detail ?? null }))) return
  pass.report.failed++
  console.error(`[vdi-reconciler] ${label(b)} failed in ${step}: ${code}`)
  const entry = auditOf(b, "failed")
  await safeAudit(pass, { ...entry, status: "failure", errorMessage: code, details: { ...entry.details, step, ...(detail && { detail }) } })
}

/** Nothing of ours is left under the VMID, or nothing can be reached: the row goes. */
async function forget(pass: Pass, b: VdiTemplateBuild, was: { reachable: boolean; foreign?: boolean; destroyed?: boolean }) {
  const { count } = await prisma.vdiTemplateBuild.deleteMany({ where: { id: b.id, step: "deleting" } })
  if (count !== 1) return
  if (!was.reachable) console.warn(`[vdi-reconciler] ${label(b)} forgotten: its connection was deleted, its copy may still be on the cluster`)
  else if (was.foreign) console.warn(`[vdi-reconciler] ${label(b)} forgotten: the VM under this VMID is not its copy, and was left alone`)
  if (was.reachable && !was.foreign && b.vmid !== null) await pass.deps.builds.copyGone(ownerOf(b), b.vmid).catch(() => undefined)
  if (was.destroyed) pass.report.destroyed++
  await safeAudit(pass, {
    action: "vdi.template.build_delete", category: "vdi", resourceType: "vdi_template_build", resourceId: b.id, resourceName: b.name, tenantId: b.tenantId,
    details: { connectionId: b.connectionId, vmid: b.vmid, vmGone: !was.destroyed },
  })
}
