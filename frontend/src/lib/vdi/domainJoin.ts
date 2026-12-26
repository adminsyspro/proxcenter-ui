/**
 * The computers of the desktops in the directory of their pool (roadmap#285):
 * made before a desktop joins, removed after its VM.
 *
 * A computer is ours by its marker, the id of the desktop. Its GUID is recorded as
 * soon as it is known, and the controller before anything is created there: a
 * process that dies in between leaves a computer the next one finds again, where it
 * was made, since another controller may not have it yet.
 */
import type { Prisma, VdiDesktop, VdiDomain, VdiPool } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"

import { computerMarker, type Directory, DirectoryError, type DirectoryErrorCode, withDirectory } from "./directory"
import { holdsLease, message, safeAudit, type Pass } from "./reconcilerPass"
import { questionOpen } from "./stepLooks"
import { newWindowsPassword } from "./windowsAccount"

/** What is remembered of the directory of a domain. Lost on a restart: it is asked again. */
export interface DomainMemory {
  /** The end of the last call: they follow one another. */
  turn: Promise<unknown>
  /** What a controller that could not be spoken to said, and until when that is taken for its answer. */
  silent: Map<string, { code: DirectoryErrorCode; until: number }>
  /** The removals of its computers under way: one after the other, so that a desktop that joins waits for one of them at most. */
  leaving?: Promise<void>
  /** The sign-in was refused, with the settings of that moment. */
  refused?: { settings: number; until: number }
}

/** Less than the time between two passes: the desktops of one pass wait once for a directory that is off. */
const SILENT_MS = 20_000
/** Each try of a wrong password counts towards the lockout of the service account, whose counter is usually cleared within the hour. */
const REFUSED_MS = 60 * 60_000

/** For this long the computers of a domain are removed before a pass has to start again. */
const LEAVING_MS = 60_000
/** Longer than the controllers of a domain take to tell each other of a computer: 3 hours between two sites, unless set otherwise. */
const REPLICATED_MS = 24 * 60 * 60_000

/** What `leaveDomain` writes in a desktop whose VM is gone, and nobody else in one being deleted. */
export const WAITS_FOR_DIRECTORY = ["ad_unreachable", "ad_refused"]

/** The controller on record, if the domain still has it. */
export const recordedController = (domain: Pick<VdiDomain, "controllers">, stored: string | null) => (stored !== null && domain.controllers.includes(stored) ? stored : null)

const unreachable = (e: DirectoryError) => e.code === "ad_unreachable" || e.code === "ad_certificate"

function memoryOf(pass: Pass, domainId: string): DomainMemory {
  const memory: DomainMemory = pass.memory.domains.get(domainId) ?? { turn: Promise.resolve(), silent: new Map() }
  pass.memory.domains.set(domainId, memory)
  return memory
}

/**
 * Signs in to the directory of a domain and gives it to `work`, one call at a time
 * for each domain: many desktops at once would each try a password that is no longer
 * right. A refused one is not tried again for an hour, unless the domain is saved.
 * `stored` is the controller to speak to, if the domain still has it; with
 * `others`, any but that one.
 */
function askDirectory<T>(pass: Pass, domainId: string, stored: string | null, work: (directory: Directory, domain: VdiDomain) => Promise<T>, others = false): Promise<T> {
  const memory = memoryOf(pass, domainId)
  const now = () => pass.deps.now().getTime()

  const call = memory.turn.then(async () => {
    const domain = await prisma.vdiDomain.findUniqueOrThrow({ where: { id: domainId } })
    const settings = domain.updatedAt.getTime()
    if (memory.refused?.settings === settings && now() < memory.refused.until) throw new DirectoryError("ad_bind_refused")
    const recorded = recordedController(domain, stored)
    const asked = others ? domain.controllers.filter(c => c !== recorded) : recorded === null ? domain.controllers : [recorded]
    const silent = memory.silent.get(asked.join())
    if (silent && now() < silent.until) throw new DirectoryError(silent.code)
    try {
      return await withDirectory({ ...domain, controllers: asked }, directory => work(directory, domain))
    } catch (e) {
      if (e instanceof DirectoryError) {
        if (e.code === "ad_bind_refused") memory.refused = { settings, until: now() + REFUSED_MS }
        if (unreachable(e)) memory.silent.set(asked.join(), { code: e.code, until: now() + SILENT_MS })
      }
      throw e
    }
  })
  memory.turn = call.catch(() => undefined)
  return call
}

/**
 * The computer `d` can join with: its own, made if there is none, with a new
 * one-time password, to be renewed again. Only for a desktop that has not joined:
 * the password of its machine would be lost. `record` writes in the row of the desktop, false when it
 * left its step: then null, and what was made goes with the desktop.
 */
export function claimComputer(
  pass: Pass, domainId: string, d: Pick<VdiDesktop, "id" | "name" | "adController">, record: (data: Prisma.VdiDesktopUncheckedUpdateManyInput) => Promise<boolean>,
): Promise<{ domain: string; controller: string; password: string } | null> {
  const marker = computerMarker(d.id)
  return askDirectory(pass, domainId, d.adController, async (directory, domain) => {
    const { controller } = directory
    if (!(await record({ adController: controller }))) return null
    const found = await directory.findComputer(d.name)
    if (found && found.marker !== marker) throw new DirectoryError("ad_name_taken")
    const password = newWindowsPassword([d.name], "")
    const { guid } = found ?? (await directory.createComputer(d.name, marker, password))
    if (!(await record({ adObjectGuid: guid, adJoinedAt: null }))) return null
    if (found) await directory.setComputerPassword(guid, marker, password)
    return { domain: domain.dnsName, controller, password }
  })
}

type Removed = { result: "deleted" | "gone" | "not_ours"; objectGuid: string | null }

/** Is there a computer to ask the directory about? The controller is recorded before anything is asked of it. */
export const inDirectory = (pool: VdiPool, d: VdiDesktop) => pool.domainId !== null && (d.adController !== null || d.adObjectGuid !== null)

/** By the GUID on record, then by the marker: one may have been made whose GUID was never recorded. */
async function removeComputer(directory: Directory, d: VdiDesktop): Promise<Removed> {
  const marker = computerMarker(d.id)
  if (d.adObjectGuid) {
    const result = await directory.deleteComputer(d.adObjectGuid, marker)
    if (result !== "gone") return { result, objectGuid: d.adObjectGuid }
  }
  const found = await directory.findComputer(d.name)
  if (found?.marker !== marker) return { result: "gone", objectGuid: d.adObjectGuid }
  return { result: await directory.deleteComputer(found.guid, marker), objectGuid: found.guid }
}

/**
 * Removes the computer of a desktop whose VM is gone. False: not done, the row has
 * to stay for the next pass, and says why. A computer that is not ours any more, or
 * whose domain nobody knows any more, is left there and named in the journal; so is
 * one that another controller than its own does not have, or not yet.
 *
 * Its own controller is waited for, since the others may not have the computer
 * yet; a day after the join they do, and one that is gone for good holds nothing.
 */
export async function leaveDomain(pass: Pass, pool: VdiPool, known: VdiDesktop): Promise<boolean> {
  // A removal that outlived its pass may have ended since this one read its rows.
  const d = await prisma.vdiDesktop.findUnique({ where: { id: known.id } })
  if (!d) return true
  if (!d.adController && !d.adObjectGuid) return true
  // A question about its join that is still open could create the computer after this look.
  const prep = pass.memory.prep.get(d.id)
  if (prep && questionOpen(prep)) return false
  const journal = (removed: Omit<Removed, "result"> & { result?: Removed["result"] }, left?: string) => safeAudit(pass, {
    action: "vdi.desktop.domain_leave", category: "vdi", resourceType: "vdi_desktop", resourceId: d.id, resourceName: d.name,
    tenantId: pool.tenantId, ...(left && { status: "warning" as const, errorMessage: left }),
    details: { poolId: pool.id, vmid: d.vmid, domainId: pool.domainId, ...removed },
  })
  if (!pool.domainId) {
    await journal({ objectGuid: d.adObjectGuid }, "ad_domain_unknown")
    return true
  }
  if (!(await holdsLease(pass))) return false
  const { domainId } = pool
  const remove = (others: boolean) => askDirectory(pass, domainId, d.adController, async directory => ({ controller: directory.controller, removed: await removeComputer(directory, d) }), others)
  const replicated = d.adJoinedAt !== null && pass.deps.now().getTime() - d.adJoinedAt.getTime() >= REPLICATED_MS
  try {
    const { controller, removed } = await remove(false).catch(e => {
      if (replicated && e instanceof DirectoryError && unreachable(e)) return remove(true)
      throw e
    })
    if (removed.result === "deleted") await journal(removed)
    if (removed.result === "gone" && controller !== d.adController) await journal(removed, "ad_gone_elsewhere")
    if (removed.result === "not_ours") await journal(removed, "ad_not_ours")
    return true
  } catch (e) {
    if (!(e instanceof DirectoryError)) {
      console.error(`[vdi-reconciler] computer of desktop ${d.id} not removed from its domain:`, message(e))
      return false
    }
    const error = unreachable(e) ? "ad_unreachable" : "ad_refused"
    if (d.error !== error) {
      console.error(`[vdi-reconciler] desktop ${d.id} has no VM any more, but its computer cannot be removed from its domain, tried again at each pass: ${error}`, e.code === error ? "" : e.code)
      await prisma.vdiDesktop.updateMany({ where: { id: d.id }, data: { error } })
    }
    return false
  }
}

/** A VM that Proxmox said is gone, what the journal will say of it, and when its computer was last asked about. */
export interface GoneVm {
  node: string
  vmGone: boolean
  triedAt: number
}
export interface Leaving {
  pool: VdiPool
  d: VdiDesktop
}

/**
 * Removes the computers of these desktops, whose VMs are gone, then has `forget`
 * them. The domains side by side; one whose earlier removals still go on is left to
 * the next pass. Nothing here takes a place in the queue of the writes to Proxmox,
 * and nobody has to wait for the end: it comes within LEAVING_MS and one question.
 */
export function startLeaving(pass: Pass, rows: Leaving[], forget: (pass: Pass, pool: VdiPool, d: VdiDesktop, gone: GoneVm) => Promise<void>): Promise<void>[] {
  const { gone } = pass.memory
  const now = () => pass.deps.now().getTime()
  const goneOf = (d: VdiDesktop): GoneVm => gone.get(d.id) ?? { node: d.node, vmGone: true, triedAt: 0 }

  const remove = async (left: Leaving[]) => {
    const until = now() + LEAVING_MS
    // The one asked about the longest ago first: none is always the last.
    for (const { pool, d } of left.sort((a, b) => goneOf(a.d).triedAt - goneOf(b.d).triedAt)) {
      if (pass.leaseLost || now() >= until) return
      const vm = { ...goneOf(d), triedAt: now() }
      gone.set(d.id, vm)
      try {
        if (await leaveDomain(pass, pool, d)) await forget(pass, pool, d, vm)
      } catch (e) {
        console.error(`[vdi-reconciler] desktop ${d.id} not removed after its VM:`, message(e))
      }
    }
  }
  return [...Map.groupBy(rows, r => r.pool.domainId ?? "")].flatMap(([domainId, left]) => {
    const memory = memoryOf(pass, domainId)
    if (memory.leaving) return []
    memory.leaving = remove(left).finally(() => { memory.leaving = undefined })
    return [memory.leaving]
  })
}
