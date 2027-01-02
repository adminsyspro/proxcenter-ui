// src/lib/proxmox/tasks.ts
//
// Shared poller for asynchronous PVE operations. Used by every code path
// that fires off a long-running PVE call (qemu create, qmrestore, qemu
// clone, storage download-url, ...) and needs to wait for the actual
// result before driving the next step.
//
// The endpoint /nodes/{node}/tasks/{upid}/status returns:
//   - status === 'running'   → still in progress, retry after a delay
//   - status === 'stopped'   → terminal; exitstatus tells us OK vs error

import type { ProxmoxClientOptions } from './client'
import { pveFetch } from './client'
import { parseUpid } from './upid'

export interface WaitForTaskOptions {
  /** Total timeout in ms before we give up. Default 10 min. */
  timeoutMs?: number
  /** Polling interval in ms. Default 3 s. */
  intervalMs?: number
  /**
   * Treat `WARNINGS: n` as success. PVE ends a task that did its job but
   * logged warnings (e.g. pct clone on a Systemd 257 guest) this way.
   */
  acceptWarnings?: boolean
}

/**
 * A refusal Proxmox gave in so many words (400 "no such task", 403): asking
 * again gets the same answer. Anything else (no route, reset, timeout, a 5xx
 * of a busy or restarting API) says nothing of the task, which goes on.
 */
function isRefusal(err: unknown): boolean {
  const status = (err as { statusCode?: unknown } | null)?.statusCode

  return typeof status === 'number' && status >= 400 && status < 500
}

type TaskStatus = { status?: string; exitstatus?: string } | null
type FinishedTask = { upid?: string; endtime?: number; status?: string }

/** One poll in this many also looks for the task among the finished ones. */
const ENDED_CHECK_EVERY = 10

/**
 * What the node says of a task, `poll` being the count of this read. A node
 * whose daemon does not clear its finished tasks calls them running for good,
 * while its list of finished tasks has their end: asked once in a while, or a
 * caller would wait out its timeout before its next step.
 */
async function readTask(conn: ProxmoxClientOptions, node: string, upid: string, poll: number): Promise<TaskStatus> {
  const status = await pveFetch<TaskStatus>(conn, `/nodes/${encodeURIComponent(node)}/tasks/${encodeURIComponent(upid)}/status`)
  const started = Number.parseInt(upid.split(':')[4] ?? '', 16)
  if (status?.status !== 'running' || poll % ENDED_CHECK_EVERY !== 0 || !Number.isFinite(started)) return status
  const finished = await pveFetch<FinishedTask[]>(conn, `/nodes/${encodeURIComponent(node)}/tasks?source=archive&since=${started}&until=${started}`).catch(() => null)
  const row = Array.isArray(finished) ? finished.find(task => task?.upid === upid && task.endtime) : null
  return row ? { status: 'stopped', exitstatus: row.status } : status
}

/**
 * Poll a PVE task until it finishes. Throws on PVE-side failure, on a
 * refusal to read the task, or on timeout; returns nothing on success.
 *
 * A poll that fails without a refusal is polled again: the task keeps
 * running on the cluster while ProxCenter cannot read it, and a caller that
 * took that failure for the task's end undid work the task then finished
 * (a clone left with its source's address, lab 03/12).
 *
 * Caller convention: after a long-running POST/PUT/DELETE that returned
 * a UPID string, await waitForTask(conn, node, upid) before assuming the
 * action is complete on the cluster.
 */
export async function waitForTask(
  conn: ProxmoxClientOptions,
  node: string,
  upid: string,
  options: WaitForTaskOptions = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 600_000
  const intervalMs = options.intervalMs ?? 3_000
  const start = Date.now()
  // The UPID names the node that runs the task. It is the only node that
  // knows it: a clone with `target` runs on the source node and answers
  // 400 "no such task" on the target (#1293). `node` is the fallback for a
  // value that is not a UPID.
  const taskNode = parseUpid(upid)?.node ?? node
  let lastPollError: unknown = null
  let polls = 0

  while (Date.now() - start < timeoutMs) {
    let status: TaskStatus = null
    try {
      status = await readTask(conn, taskNode, upid, ++polls)
      lastPollError = null
    } catch (err) {
      if (isRefusal(err)) throw err
      lastPollError = err
    }

    if (status?.status === 'stopped') {
      if (status.exitstatus === 'OK') return
      if (options.acceptWarnings && String(status.exitstatus).startsWith('WARNINGS')) return
      throw new Error(`PVE task failed: ${status.exitstatus || 'unknown error'}`)
    }

    await new Promise((r) => setTimeout(r, intervalMs))
  }

  const unread = lastPollError ? ` (last poll failed: ${(lastPollError as Error)?.message ?? lastPollError})` : ''
  throw new Error(`PVE task timed out after ${Math.round(timeoutMs / 1000)}s${unread}`)
}

/**
 * Wait until a task is known to have stopped, whatever its exit status. A
 * failed poll is retried and never ends the wait, only `timeoutMs` does: for
 * a caller that must not act on a task whose end it did not see.
 */
export async function waitForTaskStopped(
  conn: ProxmoxClientOptions,
  node: string,
  upid: string,
  options: Pick<WaitForTaskOptions, 'timeoutMs' | 'intervalMs'> = {},
): Promise<{ stopped: true; exitstatus: string } | { stopped: false }> {
  const timeoutMs = options.timeoutMs ?? 600_000
  const intervalMs = options.intervalMs ?? 3_000
  const start = Date.now()
  let polls = 0

  while (Date.now() - start < timeoutMs) {
    try {
      const status = await readTask(conn, node, upid, ++polls)
      if (status?.status === 'stopped') return { stopped: true, exitstatus: String(status.exitstatus ?? '') }
    } catch {
      // A transient failure: poll again.
    }
    await new Promise((r) => setTimeout(r, intervalMs))
  }

  return { stopped: false }
}
