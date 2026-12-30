/**
 * What a template build asks of the system in its copy (roadmap#285): what is in
 * it, to be sealed, and whether it is. The steps, the proofs and every write to
 * Proxmox are in templateBuild.ts, the same for any system.
 *
 * Which system is asked comes from the row of the build, never from the copy.
 */
import type { VdiTemplateBuild } from "@prisma/client"

import type { Done, Pending } from "./guestAgent"
import type { VdiReconcilerDeps } from "./reconciler"
import type { BuildVm, VmOwner } from "./templateBuild"
import { hasCloudDrive, windowsName, windowsRefusal, windowsSystem, type VmConfig } from "./templateBuildCopy"
import { newWindowsPassword } from "./windowsAccount"

/** `system`, `systemName`: what the copy said it is, for the row, when it did. */
export type SourceLook =
  | Pending
  | { status: "ready"; system?: string; systemName?: string }
  | { status: "refused"; code: string; detail?: string; system?: string }
export type SealState = Pending | { status: "sealed" } | { status: "failed"; detail: string }

/** The `detail` of a seal that is pending because the system knows of none: it was not started, or the copy restarted since. */
export const NOT_STARTED = "not_started"

/** They throw when Proxmox did not answer. */
export interface BuildGuest {
  /** The error of any build of this system, whose copy is not even started. */
  refused?: string
  /** Whether a template can be made of the copy, `config` being the one it runs with. */
  look(owner: VmOwner, vm: BuildVm, config: VmConfig): Promise<SourceLook>
  /** `AGENT_SILENT`: it may have started. One that is at work already answers yes. */
  startSeal(owner: VmOwner, vm: BuildVm, config: VmConfig): Promise<Done>
  /** Pending when it was never started. */
  sealState(owner: VmOwner, vm: BuildVm): Promise<SealState>
  /** The error of a build whose copy was not sealed, from the `detail` of the two above, empty when nothing was said. */
  failureCode(detail: string): string
  /** The error of a build whose copy was not sealed in time. */
  timeoutCode: string
}

/** Windows' rearm count is used up: no retry helps, nor does another copy. */
const REARM_LIMIT = /SLReArmWindows[\s\S]*0xc004d307/i
/** The built-in administrator, as Windows may call it: not to be found in its password. */
const ADMINISTRATORS = ["administrator", "administrateur", "administrador"]

export function windowsBuild(deps: VdiReconcilerDeps): BuildGuest {
  return {
    async look(owner, vm) {
      const state = await deps.windowsState(owner, vm)
      if (state.status === "pending") return state
      if (state.status === "not_windows") return { status: "refused", code: "build_not_windows" }
      const code = windowsRefusal(state)
      const system = windowsSystem(state)
      return code ? { status: "refused", code, system } : { status: "ready", system, systemName: windowsName(state) }
    },
    startSeal: (owner, vm) => deps.builds.startSysprep(owner, vm, newWindowsPassword(ADMINISTRATORS, "")),
    sealState: (owner, vm) => deps.builds.sysprepState(owner, vm),
    failureCode: detail => (REARM_LIMIT.test(detail) ? "build_sysprep_limit" : "build_sysprep_failed"),
    timeoutCode: "build_sysprep_timeout",
  }
}

/** The row says Linux since the request, from what Proxmox declares. A copy whose agent says something else is refused, and nothing is run in it. */
export function linuxBuild(deps: VdiReconcilerDeps): BuildGuest {
  return {
    async look(owner, vm, config) {
      const os = await deps.builds.guestOs(owner, vm)
      if (os.status === "ok" && os.type !== "linux") return { status: "refused", code: "build_not_linux" }
      // With a detail, the agent answered but cannot tell: the script can.
      if (os.status === "pending" && !os.detail) return os
      const source = await deps.builds.linuxSource(owner, vm, hasCloudDrive(config))
      return source.status === "ready" && os.status === "ok" && os.name ? { ...source, systemName: os.name } : source
    },
    startSeal: (owner, vm, config) => deps.builds.startLinuxSeal(owner, vm, hasCloudDrive(config)),
    sealState: (owner, vm) => deps.builds.linuxSealState(owner, vm),
    failureCode: () => "build_seal_failed",
    timeoutCode: "build_seal_timeout",
  }
}

/**
 * For a system this version does not know: its copy is not started, and nothing
 * is run in one that is on. Up to `stop`, the build ends at its next question, its
 * copy stopped and never asked to shut down. One in `convert` goes on: it was
 * proven sealed before its shutdown, and nothing is asked of its system any more.
 * An error thrown instead would leave the copy on, and its connection taken, for
 * hours.
 */
const unknownBuild: BuildGuest = {
  refused: "build_not_windows",
  look: async () => ({ status: "refused", code: "build_not_windows" }),
  startSeal: async () => ({ ok: false, detail: "" }),
  sealState: async () => ({ status: "failed", detail: "" }),
  failureCode: () => "build_not_windows",
  timeoutCode: "build_not_windows",
}

/** Null: a Windows that has not said yet which one it is, or a build older than the column. */
const WINDOWS = [null, "windows", "windows_server"]

export function buildGuest(deps: VdiReconcilerDeps, b: Pick<VdiTemplateBuild, "system">): BuildGuest {
  if (WINDOWS.includes(b.system)) return windowsBuild(deps)
  return b.system === "linux" ? linuxBuild(deps) : unknownBuild
}
