/**
 * The session of a prepared desktop as its system sees it (roadmap#285), for the rules of
 * its pool (sessionRules.ts). What ProxCenter knows of it may be wrong: a portal that
 * cannot reach it any more keeps its consoles open, and their sessions are lost here
 * while their users work. So the desktop itself is asked, and signs out only a session
 * that nobody has on screen.
 */
import type { AgentTarget } from "@/lib/guestFileRestore/writers/agent"

import { canonicalIp } from "@/lib/guestFileRestore/guestAddresses"

import { outside } from "./addressRanges"
import { act, codeOnly, failed, run } from "./guestAgent"
import { LINUX_SESSION_COMMAND, LINUX_SIGN_OUT_CUT_COMMAND, LINUX_SOURCES_COMMAND } from "./linuxScripts"
import { closeSession } from "./logoff"
import { DESKTOP_SESSION_COMMAND, RDP_SOURCES_COMMAND, SIGN_OUT_CUT_COMMAND } from "./windowsScripts"

/** A desktop short of memory, left alone for a while, takes its time to start a script. */
const LOOK_TIMEOUT_MS = 60_000

export interface DesktopSession {
  /** Somebody is signed in, their session on screen or cut. */
  signedIn: boolean
  /** Somebody has it on screen now. */
  connected: boolean
  /** Since the system started, a restart from inside included. */
  upForMs: number
}

/** `detail`: why it did not say, when it did answer. */
export async function lookAtSession(target: AgentTarget, linux: boolean, signal: AbortSignal): Promise<DesktopSession | { silent: true; detail?: string }> {
  const r = await run(target, linux ? LINUX_SESSION_COMMAND : DESKTOP_SESSION_COMMAND, signal, LOOK_TIMEOUT_MS)
  if (r.kind === "failed") return { silent: true, detail: r.detail }
  if (r.kind !== "answer") return { silent: true }
  const { signedIn, connected, upForMs } = r.value
  if (typeof signedIn !== "boolean" || typeof connected !== "boolean" || typeof upForMs !== "number") return { silent: true, detail: "unreadable_answer" }
  return { signedIn, connected, upForMs }
}

/** Signs out who is there, unless somebody has a session on screen: false then, and nothing is done. Throws as `closeSession`. */
export async function signOutCut(target: AgentTarget, linux: boolean, signal: AbortSignal): Promise<boolean> {
  const { connected } = await closeSession(target, linux ? LINUX_SIGN_OUT_CUT_COMMAND : SIGN_OUT_CUT_COMMAND, signal)
  if (typeof connected !== "boolean") throw new Error("the sign-out script printed an unexpected output")
  return !connected
}

/** Has the desktop let in to Remote Desktop these networks only, or anybody when there is none. `elsewhere`: fewer than `sessions` people are connected from them and somebody is from there; nothing was written. */
export async function limitRdp(target: AgentTarget, linux: boolean, sources: string[], sessions: number, signal: AbortSignal): Promise<{ ok: true; elsewhere: string | null } | { ok: false; detail: string }> {
  const r = linux
    ? await act(target, LINUX_SOURCES_COMMAND, { sources, sessions }, undefined, signal)
    : await act(target, RDP_SOURCES_COMMAND, { blocked: sources.length > 0 ? outside(sources) : [], sessions }, undefined, signal)
  if (r.ok === false) return failed(codeOnly(r.detail))
  const { elsewhere } = r.value
  if (elsewhere === null) return { ok: true, elsewhere }
  const address = typeof elsewhere === "string" ? canonicalIp(elsewhere.replace(/%.*$/, "")) : null
  return address ? { ok: true, elsewhere: address } : failed("unreadable_answer")
}
