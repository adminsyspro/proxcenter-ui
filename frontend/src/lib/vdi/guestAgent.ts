/**
 * How ProxCenter runs a fixed script in a desktop through the QEMU guest agent,
 * whatever its system: windowsGuest.ts and linuxGuest.ts say which scripts.
 *
 * Three outcomes everywhere. The agent is silent (booting, busy, restarting, or
 * its answer was lost): `pending`, or `AGENT_SILENT` from a function that
 * changes something, which may then have done it: all of them can be run again.
 * The guest answered no, or nonsense: a failure. Proxmox did not answer: throws.
 */
import { randomUUID } from "node:crypto"

import { agentExec, type AgentTarget } from "@/lib/guestFileRestore/writers/agent"

export type Done = { ok: true } | { ok: false; detail: string }
/** `detail`: a script did run and failed, or may not run at all. A later look may differ; to log, and to name at the timeout. */
export type Pending = { status: "pending"; detail?: string }

/** The `detail` of an action the agent gave no answer about, or that an earlier one still holds up: look, or ask again. */
export const AGENT_SILENT = "agent_silent"

const ACTION_TIMEOUT_MS = 120_000
/** A script already started is asked for this long while the agent does not answer: another one would run beside it. */
const SILENCE_MS = 20_000

/**
 * No answer from the agent, by it or by PVE on its behalf. A pid it does not
 * know: it restarted, or it gave the result, and forgot it, when PVE had
 * stopped waiting ("PID lld", as its Windows build writes any pid).
 */
export const NO_ANSWER = /guest agent is not running|no qemu guest agent|qga command '[\w-]+' failed|qga socket|guest command timed out|exec returned no pid|VM \d+ (is )?not running|parameter 'pid'|PID \S+ does not exist/i
/** The agent answered, and refused to run the command. */
export const REFUSED = /agent error:|guest-exec has been disabled/i
/** It refused because the program is not there. A Linux agent says it in English, whatever its system speaks. */
const NOT_FOUND = /failed to execute child process.*no such file or directory/i
/** It refused because its configuration forbids commands, not because this one could not start. */
const DISABLED = /guest-exec has been disabled/i

export type Outcome = { kind: "answer"; value: Record<string, unknown> } | { kind: "silent" } | { kind: "refused"; notFound: boolean; disabled: boolean } | { kind: "failed"; detail: string }

export const text = (e: unknown) => (e instanceof Error ? e.message : String(e))
export const failed = (detail: string): { ok: false; detail: string } => ({ ok: false, detail })

/** JSON in ASCII: Proxmox encodes the input byte by byte. */
export const asciiJson = (value: unknown) => JSON.stringify(value).replace(/[^\x20-\x7e]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)

/** Whether a text repeats a secret, as it is or as JSON wrote it. */
function repeats(message: string, secret: string | undefined): boolean {
  if (!secret) return false
  return [secret, JSON.stringify(secret).slice(1, -1), asciiJson(secret).slice(1, -1)].some(s => message.includes(s))
}

/**
 * Runs one of the constant scripts. `secret` is the part of `input` that must not come back in any text.
 *
 * The agent knows a command by the number of its process, and keeps an answer until it is
 * taken. Of a command nobody waited for, that may be long after, and the system gives the
 * same number again: the agent then hands over the old answer, from before anybody signed
 * in. So each question has a number of its own, `ask`, that its answer repeats. Another
 * answer is taken by now, and says nothing of what ours did: as if it was lost.
 */
export async function run(target: AgentTarget, command: string[], signal: AbortSignal, timeoutMs: number, input?: object, secret?: string): Promise<Outcome> {
  const ask = randomUUID()
  let r
  try {
    r = await agentExec(target, [...command], asciiJson({ ...input, ask }), signal, timeoutMs, { silenceMs: SILENCE_MS })
  } catch (e) {
    if (NO_ANSWER.test(text(e))) return { kind: "silent" }
    if (REFUSED.test(text(e))) return { kind: "refused", notFound: NOT_FOUND.test(text(e)), disabled: DISABLED.test(text(e)) }
    if (repeats(text(e), secret)) throw new Error("Proxmox refused the guest command")
    throw e
  }
  const value = r.exitcode === 0 && !r.truncated ? oneJsonLine(r.out) : null
  // A script that failed before it could read its input has no number to repeat.
  if (value && value.ask !== ask && (value.ok === true || value.ask !== undefined)) return { kind: "silent" }
  delete value?.ask
  if (value?.ok === true) return { kind: "answer", value }
  if (value?.ok !== false || typeof value.detail !== "string") return { kind: "failed", detail: "unreadable_answer" }
  return { kind: "failed", detail: repeats(value.detail, secret) ? "script_failed" : value.detail.slice(0, 300) }
}

function oneJsonLine(out: string): Record<string, unknown> | null {
  const line = out.trim()
  if (/[\r\n]/.test(line)) return null
  try {
    const value: unknown = JSON.parse(line)
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** An earlier script is still at work, or Windows has yet to restart after a join: nobody can say what it did. */
export const UNFINISHED = /^(?:lock: busy|restart: restart_pending)\b/

/** `run` for the functions that change something. */
export async function act(target: AgentTarget, command: string[], input: object, secret: string | undefined, signal: AbortSignal): Promise<{ ok: true; value: Record<string, unknown> } | { ok: false; detail: string }> {
  const r = await run(target, command, signal, ACTION_TIMEOUT_MS, input, secret)
  if (r.kind === "answer") return { ok: true, value: r.value }
  // An earlier run whose answer was lost is still at work: as if this one's was lost.
  if (r.kind === "failed") return failed(UNFINISHED.test(r.detail) ? AGENT_SILENT : r.detail)
  return failed(r.kind === "silent" ? AGENT_SILENT : "agent_refused")
}

/** What a look that taught nothing answers. */
export function pending(r: Outcome): Pending {
  if (r.kind === "failed") return { status: "pending", detail: r.detail }
  return r.kind === "refused" ? { status: "pending", detail: "agent_refused" } : { status: "pending" }
}

/** The step of a script, a name and a code. The other details are words of ProxCenter. */
const CODE = /^[a-z_]{1,30}: \w{1,60} 0x[0-9a-f]{8}$/
export const codeOnly = (detail: string) => (CODE.test(detail) || [AGENT_SILENT, "agent_refused", "unreadable_answer"].includes(detail) ? detail : "script_failed")
