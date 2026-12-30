// What a pod's drawer says first: the reason that keeps a container from
// running (CrashLoopBackOff, ImagePullBackOff...) rather than a phase that
// still reads Running. Pure.

import type { ContainerInfo } from './types'

export type Tone = 'ok' | 'warn' | 'bad'

/** Reasons that only mean the pod or its container is on its way. */
const STARTING = new Set(['ContainerCreating', 'PodInitializing', 'Unschedulable', 'Pending'])

/** A finished init container, or a pod that ran to its end, is not a problem. */
function done(c: ContainerInfo): boolean {
  return c.state === 'terminated:Completed'
}

/** Why the container does not run, or null when it runs (or finished cleanly). */
function blocker(c: ContainerInfo): { reason: string; tone: Tone } | null {
  if (c.ready || done(c)) return null
  if (c.waiting?.reason) return { reason: c.waiting.reason, tone: STARTING.has(c.waiting.reason) ? 'warn' : 'bad' }
  if (c.state.startsWith('terminated:')) return { reason: c.state.slice('terminated:'.length) || 'Terminated', tone: 'bad' }
  return null
}

const PHASE_TONE: Record<string, Tone> = { Running: 'ok', Succeeded: 'ok', Pending: 'warn', Failed: 'bad', Unknown: 'warn' }

/** A container that runs but fails its readiness: the pod is up yet serves nothing. */
function runsNotReady(c: ContainerInfo): boolean {
  return !c.init && !c.ready && c.state === 'running' && !c.waiting
}

/**
 * The pod's headline: `reason` first when the list gives one (podReason: Unschedulable, Evicted, OOMKilled...),
 * else what blocks a container, else the phase (in warning when a running container is not ready).
 */
export function podHeadline(phase: string, containers: ContainerInfo[], reason?: string): { label: string; tone: Tone } {
  if (reason) return { label: reason, tone: STARTING.has(reason) ? 'warn' : 'bad' }
  if (phase !== 'Succeeded') {
    for (const c of containers) {
      const b = blocker(c)
      if (b) return { label: b.reason, tone: b.tone }
    }
    if (phase === 'Running' && containers.some(runsNotReady)) return { label: phase, tone: 'warn' }
  }
  return { label: phase, tone: PHASE_TONE[phase] ?? 'warn' }
}

export interface ContainerIssue { name: string; reason: string; message?: string; exitCode?: number; notReady?: boolean }

/** One line of the "Issues detected" box, or null when the container is fine. */
export function containerIssue(c: ContainerInfo): ContainerIssue | null {
  if (runsNotReady(c)) return { name: c.name, reason: 'running', notReady: true }
  const b = blocker(c)
  if (!b) return null
  if (c.waiting?.message) return { name: c.name, reason: b.reason, message: c.waiting.message }
  if (c.lastExit) return { name: c.name, reason: b.reason, exitCode: c.lastExit.exitCode }
  return { name: c.name, reason: b.reason }
}
