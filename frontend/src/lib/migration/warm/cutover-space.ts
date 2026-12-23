/**
 * The last check before a warm cutover stops the source: does the target node
 * still have the room the guest conversion needs (conversion-space.ts)?
 *
 * The dialog checks it before the launch, but a migration may replicate for
 * days before its cutover, and the node's temporary directories fill up in the
 * meantime. Finding out once the source is off costs the VirtIO drivers and a
 * Windows its static IP; found out here it costs nothing: the source stays on
 * and the replication goes on.
 */
import type { SshTarget } from "@/lib/ssh/node-endpoint-core"

import { describeSpaceShortage, probeConversionSpace } from "./conversion-space"
import { holdBetweenPasses } from "./hold-slot"
import { appendLog, isCutoverRequested, withdrawCutoverRequest } from "./job-control"
import { resolveSyncIntervalSec } from "./sync-interval-source"

export interface CutoverSpaceGate {
  /** What is short, in one sentence, or null when the cutover can go on. */
  shortage: () => Promise<string | null>
  /**
   * Say it at the start too, before hours of copy. The dialog blocks such a
   * launch, but not one left to choose its node, nor one made through the API.
   */
  warnBeforeCopy: () => Promise<void>
  /**
   * Whether the cutover may start now. When it may not, the caller goes on
   * with its delta passes:
   * - asked by an operator, the request is taken back. A cutover that started
   *   by itself hours later, once room was made, would stop the source outside
   *   the window they chose;
   * - decided by the engine (automatic mode), this returns once there is room
   *   again, or after a sync interval so the copy stays fresh meanwhile. The
   *   job gives its place to the other migrations while it waits.
   */
  mayCutOver: (by: "operator" | "engine") => Promise<boolean>
}

export function createCutoverSpaceGate(a: {
  jobId: string
  connectionId: string
  nodeIp: SshTarget
  /** The latest conversion choice: without a conversion nothing is needed on the node. */
  wantsConversion: () => Promise<boolean>
  syncIntervalSec?: number
  sourceConnectionId: string
}): CutoverSpaceGate {
  let holdLogged = false

  const shortage = async (): Promise<string | null> => {
    if (!(await a.wantsConversion())) return null
    const space = await probeConversionSpace(a.connectionId, a.nodeIp)
    return space && !space.ok ? describeSpaceShortage(space) : null
  }

  const warnBeforeCopy = async (): Promise<void> => {
    const short = await shortage()
    if (short) await appendLog(a.jobId, `${short}. The copy starts anyway, but the cutover will not stop the source VM until there is room there`, "warn")
  }

  const mayCutOver = async (by: "operator" | "engine"): Promise<boolean> => {
    const short = await shortage()
    if (!short) return true
    if (by === "operator" || isCutoverRequested(a.jobId)) {
      await withdrawCutoverRequest(a.jobId)
      await appendLog(a.jobId, `Cutover not started: ${short}. The source VM stays on and the replication goes on. Free up space there and click "Cutover now" again, or clear the guest conversion in that dialog`, "warn")
      return false
    }
    if (!holdLogged) {
      holdLogged = true
      await appendLog(a.jobId, `Cutover on hold: ${short}. The source VM stays on and the replication goes on. The cutover starts by itself once there is room; to go on without the guest conversion, click "Cutover now" and clear it there`, "warn")
    }
    const intervalSec = await resolveSyncIntervalSec(a.syncIntervalSec, a.sourceConnectionId)
    // Asked again every 30 s: no interval left to sleep once there is room.
    await holdBetweenPasses(a.jobId, async () => (await shortage()) ? intervalSec : 0)
    return false
  }

  return { shortage, warnBeforeCopy, mayCutOver }
}
