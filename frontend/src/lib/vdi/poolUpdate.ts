/**
 * The update of a pool to another version of its template, or back to an older one
 * (roadmap#285), one part per pass of the reconciler:
 *
 * - at its time, Proxmox is asked whether the version is still there. The pool then
 *   clones it: every new desktop is one of it from now on;
 * - in a pool of desktops, those nobody has are destroyed, half of them at a time at
 *   most, and the pool gets new ones as it always does. One that a user has, or had, is
 *   never touched: it holds their files;
 * - in a pool of applications, servers go one after the other, `keepOpen` of them open at
 *   any time. One that goes is put in maintenance, waited for until nobody is on it, or
 *   until those who are were told and signed out, and is destroyed. Its replacement counts
 *   once it is open: ready, its role in service, with every application of the pool. The
 *   last one open stays so while anybody is on it, unless they are to be signed out.
 *
 * It ends by its first error, and what was not replaced stays in service, as when an
 * administrator cancels it. All it needs is in the database: another process goes on from
 * there. What is only in memory counts the answers that did not come.
 */
import type { Prisma, VdiDesktop, VdiPool, VdiPoolUpdate, VdiTemplateBuild } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"
import { DEFAULT_TENANT_ID } from "@/lib/tenant/constants"

import { enabledApps, publishDue } from "./appPublish"
import { holds, lacksProgram } from "./apps"
import { isApps, seenLately, storedInfo } from "./appsPool"
import { FREE } from "./assign"
import { ACTIVE, isBeingReplaced, isBroken, isLeftover, isReplaceable, missingDesktops, progress } from "./poolUpdateView"
import { offersRdp } from "./rdpSteps"
import { holdsLease, message, safeAudit, type Guests, type Pass, type PoolRow } from "./reconcilerPass"
import { lockRow } from "./rowLock"
import type { signOutOfServer, takeServerAway, warnServer } from "./serverActions"
import { askOnce, stepMemory, sweepSteps, type StepMemory } from "./stepLooks"
import { belongsTo } from "./templateBuildCopy"
import type { ServerSession } from "./windowsGuest"

export { missingDesktops }

/** Each asks the server itself, in its turn, and never throws. */
export interface UpdateDeps {
  takeAway: (pool: VdiPool, server: VdiDesktop, updateId: string) => ReturnType<typeof takeServerAway>
  warn: (...input: Parameters<typeof warnServer>) => ReturnType<typeof warnServer>
  signOut: (...input: Parameters<typeof signOutOfServer>) => ReturnType<typeof signOutOfServer>
}

export interface UpdateMemory extends StepMemory {
  /** Questions in a row that came to nothing. */
  failures?: number
  /** Passes in a row in which its VM could not be destroyed. */
  undestroyed?: number
  /** Of the update itself: passes in a row in which it could do nothing, and waited for nobody. */
  stuck?: number
}

/** From the message to the end of the sessions. */
export const SIGN_OUT_AFTER_MS = 5 * 60_000
/** Some 5 min of passes, for a server that restarts. */
const MAX_FAILURES = 10
/** Some 15 min of passes with nothing under way, for a server to answer and to get its applications. */
const MAX_STUCK = 30
/** End by themselves: Proxmox did not answer, or a node has no memory left for a desktop to keep on. */
const PASSING_ERRORS = ["vmid_scan_failed", "template_missing", "node_memory_full"]

type Update = VdiPoolUpdate & { build: VdiTemplateBuild | null }
type End = "done" | "stopped" | "cancelled"

/** Those being destroyed go before their replacements are cloned: they count in the quota. Not somebody else's that Proxmox refuses to destroy, which may last. */
export const waitsForDestroys = (pass: Pick<Pass, "updating">, pool: PoolRow) =>
  pass.updating.has(pool.id) && pool.desktops.some(d => isBeingReplaced(d) || (d.state === "deleting" && d.error === null))

/** Ends an update, unless it has ended already: the servers it had put in maintenance and that are still there are open again. */
export const endUpdate = (u: Pick<VdiPoolUpdate, "id" | "poolId">, state: End, error: string | null, now: Date): Promise<boolean> => prisma.$transaction(async tx => {
  const { count } = await tx.vdiPoolUpdate.updateMany({ where: { id: u.id, state: { in: ACTIVE } }, data: { state, error, endedAt: now } })
  if (count === 0) return false
  await tx.vdiDesktop.updateMany({ where: { poolId: u.poolId, updateId: u.id }, data: { maintenanceAt: null, updateId: null } })
  await tx.vdiDesktop.updateMany({ where: { poolId: u.poolId, signOutAt: { not: null } }, data: { signOutAt: null } })
  return true
})

/** Runs `work` while the update cannot end. Null when it has. */
const whileRunning = <T>(u: Update, work: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T | null> => prisma.$transaction(async tx => {
  await lockRow(tx, "vdi_pool_updates", u.id, "SHARE")
  return (await tx.vdiPoolUpdate.count({ where: { id: u.id, state: "running" } })) === 1 ? work(tx) : null
})

export const auditOfUpdate = (pool: Pick<VdiPool, "id" | "name" | "tenantId">, u: Pick<VdiPoolUpdate, "id" | "version" | "fromVersion">, phase: string) => ({
  action: "vdi.pool.version" as const, category: "vdi" as const, resourceType: "vdi_pool", resourceId: pool.id, resourceName: pool.name, tenantId: pool.tenantId,
  details: { phase, updateId: u.id, version: u.version, fromVersion: u.fromVersion },
})

async function finish(pass: Pass, pool: PoolRow, u: Update, state: "done" | "stopped", error: string | null = null) {
  if (!(await endUpdate(u, state, error, pass.deps.now()))) return
  pass.updating.delete(pool.id)
  if (error) console.error(`[vdi-reconciler] update of pool ${pool.id} to version ${u.version} stopped: ${error}`)
  await safeAudit(pass, { ...auditOfUpdate(pool, u, state), ...(error && { status: "failure" as const, errorMessage: error }) })
}

/** Where Proxmox has the template of this version, null when it says that there is none. Throws without an answer. */
async function nodeOfVersion(pass: Pass, { build }: Update): Promise<string | null> {
  if (!build || build.step !== "done" || build.vmid === null) return null
  const found = await pass.deps.builds.copyOnPve({ connectionId: build.connectionId, tenantId: DEFAULT_TENANT_ID }, build.vmid)
  return found && Number(found.config.template) === 1 && belongsTo(found.config, build) ? found.node : null
}

/** From here on the pool clones the version. False when it did not start. */
async function start(pass: Pass, pool: PoolRow, u: Update): Promise<boolean> {
  const node = await nodeOfVersion(pass, u)
  if (node === null) {
    await finish(pass, pool, u, "stopped", "template_missing")
    return false
  }
  if (!(await holdsLease(pass))) return false
  const next = { templateVmid: u.build!.vmid!, templateNode: node, lastError: null }
  const { left } = progress({ ...pool, ...next })
  const startedAt = pass.deps.now()
  const started = await prisma.$transaction(async tx => {
    const { count } = await tx.vdiPoolUpdate.updateMany({ where: { id: u.id, state: "scheduled" }, data: { state: "running", startedAt, total: left } })
    if (count === 1) {
      // Made by a ProxCenter that did not write it yet.
      await tx.vdiDesktop.updateMany({ where: { poolId: pool.id, templateVmid: null }, data: { templateVmid: pool.templateVmid } })
      await tx.vdiPool.update({ where: { id: pool.id }, data: next })
    }
    return count === 1
  })
  if (!started) return false
  for (const d of pool.desktops) d.templateVmid ??= pool.templateVmid
  Object.assign(pool, next)
  Object.assign(u, { state: "running", startedAt, total: left })
  await safeAudit(pass, auditOfUpdate(pool, u, "started"))
  return true
}

/** Is the server open, as far as its last look says, with every application of the pool? */
const isOpen = (d: VdiDesktop, apps: Awaited<ReturnType<typeof enabledApps>>) =>
  d.state === "ready" && d.maintenanceAt === null && seenLately(d) && storedInfo(d)?.roleInService === true
  // By its own time: that it is due again does not matter here.
  && d.appsWrittenAt !== null && !publishDue(d, apps, d.appsWrittenAt)

/** In service, as far as anybody knew at its last look: people may be opening something on it at this very moment, open or not. */
const mayServe = (d: VdiDesktop) => d.state === "ready" && d.maintenanceAt === null && storedInfo(d)?.roleInService === true

/** The first thing that went wrong since it started, null when nothing did. */
async function firstError(pass: Pass, pool: PoolRow, u: Update): Promise<string | null> {
  const failed = pool.desktops.find(d => d.templateVmid === pool.templateVmid && d.state === "error" && d.createdAt >= u.startedAt!)
  if (failed) return failed.error ?? "provision_interrupted"
  for (const d of pool.desktops.filter(isBeingReplaced)) {
    const mem = stepMemory(pass.memory.updates, d.id, u.id, pass.now.getTime())
    // The reconciler tries again at each pass.
    mem.undestroyed = d.error === "destroy_failed" ? (mem.undestroyed ?? 0) + 1 : 0
    if (mem.undestroyed >= MAX_FAILURES) return "destroy_failed"
  }
  if (pool.lastError && !PASSING_ERRORS.includes(pool.lastError)) return pool.lastError
  if (pool.lastError === "template_missing" && (await nodeOfVersion(pass, u)) === null) return "template_missing"
  if (!isApps(pool)) return null
  const apps = await enabledApps(pool.id)
  const [now, before] = [true, false].map(is => pool.desktops.filter(d => (d.templateVmid === pool.templateVmid) === is && d.state === "ready"))
  return apps.some(app => now.some(d => lacksProgram(d, app)) && before.some(d => holds(d, app))) ? "update_app_missing" : null
}

/** One that failed before anybody had it takes a place, and holds back the pool. */
async function removeBroken(u: Update, pool: PoolRow) {
  for (const d of pool.desktops.filter(x => isBroken(pool, x) || isLeftover(pool, u, x))) {
    const { count } = await whileRunning(u, tx => tx.vdiDesktop.updateMany({ where: { id: d.id, state: "error", error: d.error, assignedVdiUserId: null }, data: { state: "deleting", error: null, updateId: u.id } })) ?? { count: 0 }
    if (count === 1) Object.assign(d, { state: "deleting", error: null, updateId: u.id })
  }
}

async function replaceDesktops(u: Update, pool: PoolRow) {
  const { left, underway, destroying } = progress(pool)
  // One may have come back since the start.
  const more = Math.ceil(Math.max(u.total ?? 0, left) / 2) - Math.max(underway, destroying)
  const free = pool.desktops.filter(d => isReplaceable(pool, d)).sort((a, b) => a.vmid - b.vmid)
  let taken = 0
  for (const d of free) {
    if (taken >= Math.max(more, 0)) return
    // A user may be taking it at this very moment: the claim wins, and the next one goes.
    const { count } = await whileRunning(u, tx => tx.vdiDesktop.updateMany({ where: { id: d.id, ...FREE, templateVmid: d.templateVmid }, data: { state: "deleting", updateId: u.id } })) ?? { count: 0 }
    if (count === 0) continue
    taken++
    Object.assign(d, { state: "deleting", updateId: u.id })
  }
}

const peopleOn = (d: VdiDesktop) => storedInfo(d)?.sessions ?? []

/**
 * Puts in maintenance the servers that may go: those nobody can use first, then those
 * nobody is sure of, then those that take the fewest people. One that may serve people
 * only goes while `keepOpen` others are open for sure: its applications may be being
 * written at this very moment, or its last look be old. Says what holds back the next
 * one: people on the last server, or too few others open.
 */
async function sendAway(pass: Pass, u: Update, pool: PoolRow, open: Set<string>): Promise<"people" | "others" | null> {
  const keep = Math.min(u.keepOpen, Math.max(0, pool.maxSize - 1))
  const rank = (d: VdiDesktop) => (open.has(d.id) ? 2 : mayServe(d) ? 1 : 0)
  const next = pool.desktops.filter(d => isReplaceable(pool, d) && d.maintenanceAt === null)
    .sort((a, b) => rank(a) - rank(b) || peopleOn(a).length - peopleOn(b).length || a.vmid - b.vmid)
  for (const d of next) {
    if (rank(d) > 0) {
      const others = open.size - Number(open.has(d.id))
      if (others < keep) return "others"
      if (others === 0 && u.sessions === "wait" && !seenLately(d)) return "others"
      if (others === 0 && u.sessions === "wait" && peopleOn(d).length > 0) return "people"
    }
    const data = { maintenanceAt: pass.deps.now(), updateId: u.id, signOutAt: null }
    const { count } = await whileRunning(u, tx => tx.vdiDesktop.updateMany({ where: { id: d.id, state: "ready", maintenanceAt: null }, data })) ?? { count: 0 }
    if (count === 0) continue
    open.delete(d.id)
    Object.assign(d, data)
  }
  return null
}

const MESSAGES: Record<string, { title: string; text: string }> = {
  en: { title: "Maintenance", text: "This server is about to be updated. Save your work: your session will be closed in 5 minutes. You can then open your applications again." },
  fr: { title: "Maintenance", text: "Ce serveur va être mis à jour. Enregistrez votre travail : votre session sera fermée dans 5 minutes. Vous pourrez ensuite rouvrir vos applications." },
  de: { title: "Wartung", text: "Dieser Server wird aktualisiert. Speichern Sie Ihre Arbeit: Ihre Sitzung wird in 5 Minuten geschlossen. Danach können Sie Ihre Anwendungen wieder öffnen." },
  es: { title: "Mantenimiento", text: "Este servidor se va a actualizar. Guarde su trabajo: su sesión se cerrará en 5 minutos. Después podrá volver a abrir sus aplicaciones." },
  ko: { title: "유지 관리", text: "이 서버가 곧 업데이트됩니다. 작업을 저장하세요. 세션이 5분 후에 종료됩니다. 그 후 애플리케이션을 다시 열 수 있습니다." },
  "zh-CN": { title: "维护", text: "此服务器即将更新。请保存您的工作：您的会话将在 5 分钟后关闭。之后您可以重新打开应用程序。" },
}
export const UPDATE_LOCALES = Object.keys(MESSAGES)

type Step = "waiting" | "warned" | "signed_out" | "failed" | Awaited<ReturnType<UpdateDeps["takeAway"]>>

/** One question to a server in maintenance: is it empty, or who is on it is told, then signed out. Null when there is nothing to ask. */
function nextStep(pass: Pass, u: Update, pool: PoolRow, d: VdiDesktop): (() => Promise<Step>) | null {
  const people = seenLately(d) ? peopleOn(d) : []
  if (people.length === 0) return () => pass.deps.updates.takeAway(pool, d, u.id)
  if (u.sessions !== "close") return null
  const now = pass.deps.now()
  if (d.signOutAt === null) {
    // Whoever came after its last look must hear it too: the next one has them.
    if (d.serverSeenAt! <= d.maintenanceAt!) return null
    return () => pass.deps.updates.warn(pool, d, people, MESSAGES[u.locale] ?? MESSAGES.en)
  }
  if (d.signOutAt > now) return null
  return async () => {
    const closed = await Promise.all(people.map((s: ServerSession) => pass.deps.updates.signOut(pool, d, s)))
    return closed.some(r => r === "silent" || r === "failed") ? "failed" : "signed_out"
  }
}

/** Why the update must stop, when it must. */
async function drain(pass: Pass, u: Update, pool: PoolRow, d: VdiDesktop, open: Set<string>): Promise<string | null> {
  const mem = stepMemory(pass.memory.updates, d.id, u.id, pass.now.getTime())
  const ask = nextStep(pass, u, pool, d)
  if (!ask && !mem.call) return null
  const step = await askOnce<Step>(mem, () => pass.deps.now().getTime(), ask ?? (async () => "waiting"), e => {
    console.error(`[vdi-reconciler] server ${d.id} (VMID ${d.vmid}) not asked to leave:`, message(e))
  })
  if (step === null || step === "waiting" || step === "changed") return null
  if (step === "failed" || (typeof step === "object" && step.ok === false && step.code === "server_silent")) {
    mem.failures = (mem.failures ?? 0) + 1
    if (mem.failures < MAX_FAILURES) return null
    return step === "failed" ? "update_sessions_open" : "server_silent"
  }
  mem.failures = 0
  if (step === "warned") {
    const signOutAt = new Date(pass.deps.now().getTime() + SIGN_OUT_AFTER_MS)
    await whileRunning(u, tx => tx.vdiDesktop.updateMany({ where: { id: d.id, state: "ready", signOutAt: null, maintenanceAt: { not: null } }, data: { signOutAt } }))
  } else if (typeof step === "object" && step.ok === true) Object.assign(d, { state: "deleting", updateId: u.id })
  // Somebody came right before it closed, and has no other server to go to.
  else if (typeof step === "object" && open.size === 0 && u.sessions === "wait") {
    await whileRunning(u, tx => tx.vdiDesktop.updateMany({ where: { id: d.id, state: "ready", updateId: u.id }, data: { maintenanceAt: null, updateId: null } }))
  }
  return null
}

/** Why the update must stop, once it could do nothing for long: nothing is being made, destroyed nor emptied, and it is not people it waits for. */
function whyStuck(pass: Pass, u: Update, pool: PoolRow, open: Set<string>, held: "people" | "others" | null): string | null {
  const { underway, destroying } = progress(pool)
  const mem = stepMemory(pass.memory.updates, u.id, u.id, pass.now.getTime())
  const busy = underway + destroying > 0 || held === "people" || pool.desktops.some(d => isReplaceable(pool, d) && d.maintenanceAt !== null)
  mem.stuck = busy ? 0 : (mem.stuck ?? 0) + 1
  if (mem.stuck < MAX_STUCK) return null
  const notOpen = pool.desktops.filter(d => d.state === "ready" && d.maintenanceAt === null && !open.has(d.id))
  if (notOpen.length === 0) return "update_too_few_open"
  return notOpen.some(seenLately) ? "update_not_open" : "server_silent"
}

async function replaceServers(pass: Pass, u: Update, pool: PoolRow) {
  const apps = await enabledApps(pool.id)
  const open = new Set(pool.desktops.filter(d => isOpen(d, apps)).map(d => d.id))
  const stuck = whyStuck(pass, u, pool, open, await sendAway(pass, u, pool, open))
  if (stuck) return finish(pass, pool, u, "stopped", stuck)
  const errors = await Promise.all(pool.desktops.filter(d => isReplaceable(pool, d) && d.maintenanceAt !== null).map(d => drain(pass, u, pool, d, open)))
  const error = errors.find(e => e !== null)
  if (error) await finish(pass, pool, u, "stopped", error)
}

/** Nothing left to replace, and as many desktops as the pool is to have, all of them ready; the servers open, but those an administrator closed. */
async function isOver(pool: PoolRow): Promise<boolean> {
  const { left, underway, destroying } = progress(pool)
  if (left + underway + destroying > 0) return false
  if (!isApps(pool)) return true
  const apps = await enabledApps(pool.id)
  return pool.desktops.every(d => d.templateVmid !== pool.templateVmid || d.state !== "ready" || d.maintenanceAt !== null || isOpen(d, apps))
}

async function advance(pass: Pass, u: Update, pool: PoolRow, guests: Guests | null) {
  // The looks of this pass wrote what they saw. In place: the pass goes on with these very objects.
  const rows = new Map((await prisma.vdiDesktop.findMany({ where: { poolId: pool.id } })).map(d => [d.id, d]))
  for (const d of pool.desktops) Object.assign(d, rows.get(d.id))
  if (u.state === "scheduled" && (u.startAt > pass.now || !(await start(pass, pool, u)))) return
  if (!(await holdsLease(pass))) return
  pass.updating.add(pool.id)
  const error = await firstError(pass, pool, u)
  if (error) return finish(pass, pool, u, "stopped", error)
  if (!pool.desktops.some(d => isLeftover(pool, u, d)) && await isOver(pool)) return finish(pass, pool, u, "done")
  // Nothing is destroyed that could not be cloned again: neither while it is paused, nor while the inventory does not show the template.
  if (!pool.enabled || !offersRdp(pool) || !guests?.get(pool.templateVmid)?.template) return
  await removeBroken(u, pool)
  await (isApps(pool) ? replaceServers(pass, u, pool) : replaceDesktops(u, pool))
}

export async function runPoolUpdates(pass: Pass, pools: { pool: PoolRow; guests: Guests | null }[]): Promise<void> {
  const updates = await prisma.vdiPoolUpdate.findMany({ where: { state: { in: ACTIVE } }, include: { build: true } })
  const running = updates.flatMap(u => {
    const found = pools.find(p => p.pool.id === u.poolId)
    return found && !found.pool.deletingAt ? [{ u, ...found }] : []
  })
  sweepSteps(pass.memory.updates, new Set(running.flatMap(r => [r.u.id, ...r.pool.desktops.map(d => d.id)])))
  // Side by side: a server that is slow to answer holds back its own pool only.
  await Promise.all(running.map(({ u, pool, guests }) => advance(pass, u, pool, guests)
    .catch(e => console.error(`[vdi-reconciler] update of pool ${pool.id} not advanced:`, message(e)))))
}
