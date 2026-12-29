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
import { windowsRefusal, windowsSystem, type VmConfig } from "./templateBuildCopy"
import { newWindowsPassword } from "./windowsAccount"

/** `system`: what the copy said it is, for the row, when it did. */
export type SourceLook =
  | Pending
  | { status: "ready"; system?: string }
  | { status: "refused"; code: string; detail?: string; system?: string }
export type SealState = Pending | { status: "sealed" } | { status: "failed"; detail: string }

/** They throw when Proxmox did not answer. */
export interface BuildGuest {
  /** Whether a template can be made of the copy, `config` being the one it runs with. */
  look(owner: VmOwner, vm: BuildVm, config: VmConfig): Promise<SourceLook>
  /** `AGENT_SILENT`: it may have started. One that is at work already answers yes. */
  startSeal(owner: VmOwner, vm: BuildVm): Promise<Done>
  /** Pending when it was never started. */
  sealState(owner: VmOwner, vm: BuildVm): Promise<SealState>
  /** The error of a build whose copy was not sealed, from the `detail` of the two above. */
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
      return code ? { status: "refused", code, system } : { status: "ready", system }
    },
    startSeal: (owner, vm) => deps.builds.startSysprep(owner, vm, newWindowsPassword(ADMINISTRATORS, "")),
    sealState: (owner, vm) => deps.builds.sysprepState(owner, vm),
    failureCode: detail => (REARM_LIMIT.test(detail) ? "build_sysprep_limit" : "build_sysprep_failed"),
    timeoutCode: "build_sysprep_timeout",
  }
}

/**
 * For a system this version does not know: nothing is run in the copy, and the
 * build ends at its first question, its copy stopped. An error thrown instead
 * would leave the copy on, and its connection taken, for hours.
 */
const unknownBuild: BuildGuest = {
  look: async () => ({ status: "refused", code: "build_not_windows" }),
  startSeal: async () => ({ ok: false, detail: "unknown_system" }),
  sealState: async () => ({ status: "failed", detail: "unknown_system" }),
  failureCode: () => "build_not_windows",
  timeoutCode: "build_not_windows",
}

/** Null: a Windows that has not said yet which one it is, or a build older than the column. */
const WINDOWS = [null, "windows", "windows_server"]

export const buildGuest = (deps: VdiReconcilerDeps, b: Pick<VdiTemplateBuild, "system">): BuildGuest => (WINDOWS.includes(b.system) ? windowsBuild(deps) : unknownBuild)
