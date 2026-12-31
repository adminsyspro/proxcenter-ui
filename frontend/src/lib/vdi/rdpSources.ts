/**
 * Who may reach Remote Desktop on the desktops (roadmap#285). The portal holds a session
 * to the rules of its pool; somebody who connects to a desktop without it is held to
 * nothing. So a desktop lets in the addresses the portals reach it from, and no other.
 *
 * Those are not the sources the broker accepts a portal from: a desktop may see it behind
 * a translation of addresses. The administrator gives them, portal by portal. As long as
 * one enabled portal has none, nothing is closed: its users would be shut out.
 *
 * Written through the guest agent, which needs no network: an address that is wrong is
 * put right the same way. A desktop with a session that comes from none of them is left
 * as it is, and says from where: most often the portal, at an address nobody gave. Only
 * the sessions ProxCenter opened hold it back, or anybody who can connect to the port,
 * without a password, would keep it open.
 *
 * What a desktop was told is written in our table once it confirms it, and marked unsure
 * from before it is asked: an answer that is lost would leave the table wrong for good.
 * It is told again from time to time: a disk put back to an earlier day, or a firewall
 * emptied from inside, forgets it.
 */
import type { VdiDesktop, VdiPool } from "@prisma/client"

import { prisma } from "@/lib/db/prisma"

import { inAgentTurn } from "./agentTurns"
import { isPrepared } from "./assign"
import { isClosing } from "./poolRules"
import { locatedForWrite, nodeOf, offersRdp } from "./rdpSteps"
import { isOurs, LeaseLost, message, schedule, type Guests, type Pass, type PoolRow } from "./reconcilerPass"

const TRY_AGAIN_MS = 5 * 60_000
const TELL_AGAIN_MS = 60 * 60_000
const TURN_LIMIT_MS = 5 * 60_000

/** `elsewhere`: the address somebody is connected from, which is not one of them. Nothing was written. */
export type SourcesAnswer = { ok: true; elsewhere: string | null } | { ok: false; detail: string }

/** The addresses every desktop is to let in, normalised and sorted; empty: any. Null without an enabled portal: they stay as they are, since nobody opens them. */
export async function wantedSources(): Promise<string[] | null> {
  const portals = await prisma.vdiPortal.findMany({ where: { enabled: true }, select: { rdpSources: true } })
  if (portals.length === 0) return null
  if (portals.some(p => p.rdpSources.length === 0)) return []
  return [...new Set(portals.flatMap(p => p.rdpSources))].sort()
}

/** What the desktops say of it on the screen: `elsewhere ADDRESS`, or `not_written`. */
const ELSEWHERE = "elsewhere "
export const sourcesError = (code: string | null) =>
  code === null ? null : code.startsWith(ELSEWHERE) ? { code: "elsewhere" as const, address: code.slice(ELSEWHERE.length) } : { code: "not_written" as const, address: null }

async function limit(pass: Pass, pool: VdiPool, d: VdiDesktop, guests: Guests, wanted: string[]): Promise<void> {
  const note = (data: Partial<Pick<VdiDesktop, "rdpSources" | "rdpSourcesError" | "rdpSourcesUnsure">>) => prisma.vdiDesktop.updateMany({ where: { id: d.id }, data })
  let answer: SourcesAnswer | null
  try {
    answer = await inAgentTurn(d.id, AbortSignal.timeout(TURN_LIMIT_MS), async () => {
      const vm = await locatedForWrite(pass, pool, d, guests, { state: d.state, closingAt: null })
      if (!vm) return null
      const sessions = await prisma.vdiSession.count({ where: { desktopId: d.id, endedAt: null } })
      await note({ rdpSourcesUnsure: true })
      return pass.deps.limitRdp(pool, vm, wanted, sessions)
    })
  } catch (e) {
    if (!(e instanceof LeaseLost)) await note({ rdpSourcesError: "not_written" })
    throw e
  }
  // Deleted, opened or closed meanwhile: at the next pass.
  if (answer === null) {
    pass.memory.sources.delete(d.id)
    return
  }
  if (answer.ok === false) {
    await note({ rdpSourcesError: "not_written" })
    throw new Error(answer.detail)
  }
  await note(answer.elsewhere === null ? { rdpSources: wanted, rdpSourcesError: null, rdpSourcesUnsure: false } : { rdpSourcesError: ELSEWHERE + answer.elsewhere, rdpSourcesUnsure: d.rdpSourcesUnsure })
}

/** Those that let in others than `wanted`, or may, in the queue of the pass; and now and then those that let in some only. In a paused pool too: its desktops are still there. */
export async function scheduleSources(pass: Pass, pool: PoolRow, guests: Guests | null, wanted: string[]): Promise<void> {
  if (!guests || pool.deletingAt || !offersRdp(pool) || pass.leaseLost) return
  const now = pass.now.getTime()
  const asked = wanted.join()
  const isDone = (d: VdiDesktop) => !d.rdpSourcesUnsure && d.rdpSources.join() === asked
  // What could not be written is not to be any more.
  const settled = pool.desktops.filter(d => d.rdpSourcesError !== null && isDone(d)).map(d => d.id)
  if (settled.length > 0) await prisma.vdiDesktop.updateMany({ where: { id: { in: settled } }, data: { rdpSourcesError: null } })
  for (const d of pool.desktops) {
    if (!["ready", "assigned", "in_use"].includes(d.state) || !isPrepared(d) || !isOurs(d, guests)) continue
    // Told again once it is back.
    if (guests.get(d.vmid)?.status !== "running") {
      pass.memory.sources.delete(d.id)
      continue
    }
    const done = isDone(d)
    if ((done && wanted.length === 0) || isClosing(d, now)) continue
    const tried = pass.memory.sources.get(d.id)
    // Others were asked for since: at once.
    if (tried?.asked === asked && now - tried.at < (done ? TELL_AGAIN_MS : TRY_AGAIN_MS)) continue
    schedule(pass, {
      pool,
      about: d.id,
      node: nodeOf(d, guests),
      run: async () => {
        pass.memory.sources.set(d.id, { asked, at: pass.deps.now().getTime() })
        await limit(pass, pool, d, guests, wanted)
      },
      done: async r => {
        if (r.status === "rejected" && !(r.reason instanceof LeaseLost)) console.error(`[vdi-reconciler] who may reach desktop ${d.id} (VMID ${d.vmid}) not written: ${message(r.reason)}`)
      },
    })
  }
}

/** Forgets the desktops that are gone. */
export function sweepSources(pass: Pass, pools: PoolRow[]) {
  const there = new Set(pools.flatMap(p => p.desktops.map(d => d.id)))
  for (const id of pass.memory.sources.keys()) if (!there.has(id)) pass.memory.sources.delete(id)
}
