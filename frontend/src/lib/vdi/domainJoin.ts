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
  /** The sign-in was refused, with the settings of that moment. */
  refused?: { settings: number; until: number }
}

/** Less than the time between two passes: the desktops of one pass wait once for a directory that is off. */
const SILENT_MS = 20_000
/** Each try of a wrong password counts towards the lockout of the service account, whose counter is usually cleared within the hour. */
const REFUSED_MS = 60 * 60_000

/**
 * Signs in to the directory of a domain and gives it to `work`, one call at a time
 * for each domain: many desktops at once would each try a password that is no longer
 * right. A refused one is not tried again for an hour, unless the domain is saved.
 * `stored` is the controller to speak to, if the domain still has it.
 */
function askDirectory<T>(pass: Pass, domainId: string, stored: string | null, work: (directory: Directory, domain: VdiDomain) => Promise<T>): Promise<T> {
  const memory: DomainMemory = pass.memory.domains.get(domainId) ?? { turn: Promise.resolve(), silent: new Map() }
  pass.memory.domains.set(domainId, memory)
  const now = () => pass.deps.now().getTime()

  const call = memory.turn.then(async () => {
    const domain = await prisma.vdiDomain.findUniqueOrThrow({ where: { id: domainId } })
    const settings = domain.updatedAt.getTime()
    if (memory.refused?.settings === settings && now() < memory.refused.until) throw new DirectoryError("ad_bind_refused")
    const controller = stored !== null && domain.controllers.includes(stored) ? stored : undefined
    const silent = memory.silent.get(controller ?? "")
    if (silent && now() < silent.until) throw new DirectoryError(silent.code)
    try {
      return await withDirectory(domain, directory => work(directory, domain), { controller })
    } catch (e) {
      if (e instanceof DirectoryError) {
        if (e.code === "ad_bind_refused") memory.refused = { settings, until: now() + REFUSED_MS }
        if (e.code === "ad_unreachable" || e.code === "ad_certificate") memory.silent.set(controller ?? "", { code: e.code, until: now() + SILENT_MS })
      }
      throw e
    }
  })
  memory.turn = call.catch(() => undefined)
  return call
}

/**
 * The computer `d` can join with: its own, made if there is none, with a new
 * one-time password. Only for a desktop that has not joined: the password of its
 * machine would be lost. `record` writes in the row of the desktop, false when it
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
    if (!(await record({ adObjectGuid: guid }))) return null
    if (found) await directory.setComputerPassword(guid, marker, password)
    return { domain: domain.dnsName, controller, password }
  })
}

type Removed = { result: "deleted" | "gone" | "not_ours"; objectGuid: string | null }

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
 * whose domain nobody knows any more, is left there and named in the journal.
 */
export async function leaveDomain(pass: Pass, pool: VdiPool, d: VdiDesktop): Promise<boolean> {
  // The controller is recorded before anything is asked of it.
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
  try {
    const removed = await askDirectory(pass, pool.domainId, d.adController, directory => removeComputer(directory, d))
    if (removed.result === "deleted") await journal(removed)
    if (removed.result === "not_ours") await journal(removed, "ad_not_ours")
    return true
  } catch (e) {
    if (!(e instanceof DirectoryError)) {
      console.error(`[vdi-reconciler] computer of desktop ${d.id} not removed from its domain:`, message(e))
      return false
    }
    const error = e.code === "ad_unreachable" || e.code === "ad_certificate" ? "ad_unreachable" : "ad_refused"
    if (d.error !== error) {
      console.error(`[vdi-reconciler] desktop ${d.id} has no VM any more, but its computer cannot be removed from its domain, tried again at each pass: ${error}`, e.code === error ? "" : e.code)
      await prisma.vdiDesktop.updateMany({ where: { id: d.id }, data: { error } })
    }
    return false
  }
}
