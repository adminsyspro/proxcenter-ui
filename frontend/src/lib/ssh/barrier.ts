// The one check every command ProxCenter sends to a node goes through
// (roadmap#107), whatever the path: relayed by the orchestrator, sent over
// the frontend's own SSH connection, streamed, fed on stdin, or run without
// any orchestrator (Community).
//
// A command names its operation (SSHExecOpts.op, lib/ssh/catalog/ops). For
// an EXACT operation the command must match one of that operation's shapes,
// generated from the builders into ssh-catalog.json; the orchestrator reads
// the same file. A TRANSITIONAL operation (a migration family not converted
// yet) passes, as it did before the catalog. A command without an operation
// never passes. A refused command is recorded in the audit log (Security).

import catalog from './catalog/ssh-catalog.json'
import { isExactOp, isTransitionalOp } from './catalog/ops'
import { resolveSudo } from './sudo'

export const SSH_COMMAND_REFUSED = 'SSH_COMMAND_REFUSED'

export type RefusalReason = 'no-operation' | 'unknown-operation' | 'shape' | 'orchestrator'

export type Verdict =
  | { ok: true; op: string; line: string; kind: 'exact'; shape: string; readOnly: boolean }
  | { ok: true; op: string; line: string; kind: 'transitional' }
  | { ok: false; op: string | null; line: string; reason: RefusalReason }

export type Refusal = Extract<Verdict, { ok: false }>

/** Whether the barrier refused (a guard: `!verdict.ok` does not narrow without strictNullChecks). */
export function isRefusal(verdict: Verdict): verdict is Refusal {
  return verdict.ok === false
}

interface CatalogFile {
  version: number
  ops: Record<string, { shapes: { name: string; pattern: string; readOnly?: boolean }[] }>
}

const SHAPES: Map<string, { name: string; re: RegExp; readOnly: boolean }[]> = new Map(
  Object.entries((catalog as CatalogFile).ops).map(([op, spec]) => [
    op,
    spec.shapes.map(s => ({ name: s.name, re: new RegExp(`^(?:${s.pattern})$`), readOnly: s.readOnly === true })),
  ]),
)

/**
 * Judge `line`, sent under operation `op`. `sent` is the line as it will
 * reach the node when it differs (asRoot() marks resolved to `sudo -n`); by
 * default the line with its marks resolved for a root account.
 */
export function judgeNodeCommand(op: string | null | undefined, line: string, sent?: string): Verdict {
  if (!op) return { ok: false, op: null, line, reason: 'no-operation' }
  if (isTransitionalOp(op)) return { ok: true, op, line, kind: 'transitional' }
  if (!isExactOp(op)) return { ok: false, op, line, reason: 'unknown-operation' }

  const text = sent ?? resolveSudo(line, false)
  const shape = SHAPES.get(op)?.find(s => s.re.test(text))

  return shape ? { ok: true, op, line, kind: 'exact', shape: shape.name, readOnly: shape.readOnly } : { ok: false, op, line, reason: 'shape' }
}

// ---------------------------------------------------------------- record

const REASON_TEXT: Record<RefusalReason, string> = {
  'no-operation': 'the command names no operation',
  'unknown-operation': 'the operation is not in the catalog',
  shape: 'the command is not a shape of its operation',
  orchestrator: 'the orchestrator refused a command the frontend accepted (the two catalogs differ)',
}

// The same refusal repeated (a poll every few seconds) is recorded once per window.
const RECORD_WINDOW_MS = 10 * 60_000
const recorded = new Map<string, number>()

/**
 * Record a command the barrier refused. Nothing derived from the command
 * text is kept, not even a hash: it may carry a password (an ESXi, vCenter
 * or SMB credential of a migration), and a short hash of a weak one can be
 * guessed offline. The operation, the reason and the node say enough.
 */
export async function recordRefusal(
  verdict: { op: string | null; line: string; reason: RefusalReason },
  ctx: { connectionId?: string; host: string },
): Promise<void> {
  const key = `${verdict.op}|${verdict.reason}|${ctx.host}`
  const now = Date.now()
  const last = recorded.get(key)

  console.warn(`[ssh] refused: operation ${verdict.op ?? '(none)'} on ${ctx.host}: ${REASON_TEXT[verdict.reason]}`)
  if (last !== undefined && now - last < RECORD_WINDOW_MS) return
  recorded.set(key, now)
  if (recorded.size > 1000) recorded.clear()

  try {
    const { audit } = await import('@/lib/audit')

    await audit({
      action: 'ssh_command_refused',
      category: 'security',
      resourceType: 'connection',
      resourceId: ctx.connectionId,
      details: { operation: verdict.op, reason: verdict.reason, host: ctx.host, length: verdict.line.length },
      status: 'failure',
      errorMessage: REASON_TEXT[verdict.reason],
    })
  } catch (e) {
    console.error('[ssh] cannot audit the SSH command refusal:', (e as Error)?.message)
  }
}

/** The answer an executor returns for a refused command. */
export function refusalResult(verdict: { op: string | null; reason: RefusalReason }): { success: false; error: string; code: string } {
  return {
    success: false,
    error: `ProxCenter refused this SSH command (operation ${verdict.op ?? 'none'}): ${REASON_TEXT[verdict.reason]}.`,
    code: SSH_COMMAND_REFUSED,
  }
}
