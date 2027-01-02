// src/lib/vdc/cpuKeep.ts
// The compute policy of a vDC refuses a tenant some CPU settings. A rollback,
// a clone of a snapshot and a restore bring back those of another time: they
// go through, and the guest keeps the ones it has now.
import { NextResponse } from 'next/server'

import { pveFetch, type ProxmoxClientOptions } from '@/lib/proxmox/client'
import { askThenPutBack, guestHolds, type PutBackTarget } from '@/lib/proxmox/guestPutBack'

import {
  ADVANCED_KEYS, isPolicyRestrictive, loadCpuCapabilitiesIfNeeded, parseCpuProperty, PVE_DEFAULT_CPU_MODEL,
  validateCpuAgainstPolicy, type VdcComputePolicy,
} from './computePolicy'

type GuestConfig = Record<string, unknown>

/** The settings to keep, null for one the guest must not have. */
export type KeptCpu = Record<string, string | null>

const holds = guestHolds<KeptCpu>('cpu')

export const cpuHeld = holds.held

/** The settings being put back on a guest. Asked before its config is read: they may be back by the time it is judged. */
export const cpuHold = holds.get

/** For an operation that would lock the guest before its settings are put back. */
export function cpuBusy(): NextResponse {
  return NextResponse.json({ error: 'The CPU settings of this guest are still being set up, try again in a few seconds', code: 'CPU_BUSY' }, { status: 409 })
}

/** A setting as Proxmox applies it: no limit and no NUMA are also written 0. */
function setting(key: string, value: unknown): string | null {
  const text = String(value ?? '')
  if (text === '' || (key !== 'cpu' && key !== 'cpuunits' && Number(text) === 0)) return null
  return text
}

export interface CpuCopy {
  conn: ProxmoxClientOptions
  connectionId: string
  node: string
  type: string
  /** The guest whose settings are kept. */
  vmid: string | number
  policy: VdcComputePolicy | null | undefined
  /** Its config. */
  now: GuestConfig
  /** The configs the operation may write instead. */
  sources: GuestConfig[]
  /** Its `cpuHold`, asked before `now` was read. */
  held: KeptCpu | undefined
}

/**
 * What the tenant would change by this operation and could not by an edit;
 * null when there is nothing to keep.
 */
export async function cpuToKeep(copy: CpuCopy): Promise<KeptCpu | null> {
  const { policy, type, sources } = copy
  if (!policy || !isPolicyRestrictive(policy)) return null
  const now: GuestConfig = { ...copy.now, ...(copy.held ?? cpuHold(copy.connectionId, copy.vmid)) }
  const changed = (key: string) => sources.filter(source => setting(key, source[key]) !== setting(key, now[key]))
  const kept: KeptCpu = {}

  if (!policy.cpuAdvancedSettings) {
    // A container has no NUMA.
    for (const key of ADVANCED_KEYS.filter(k => type !== 'lxc' || k !== 'numa')) {
      if (changed(key).length > 0) kept[key] = setting(key, now[key])
    }
  }

  // Nor a CPU model.
  const lines = type === 'lxc' ? [] : changed('cpu').map(source => setting('cpu', source.cpu) ?? PVE_DEFAULT_CPU_MODEL)
  if (lines.length > 0) {
    const clusterCapabilities = await loadCpuCapabilitiesIfNeeded(policy, { cpu: lines[0] }, () =>
      pveFetch(copy.conn, `/nodes/${encodeURIComponent(copy.node)}/capabilities/qemu/cpu`))
    const currentModel = parseCpuProperty(setting('cpu', now.cpu) ?? PVE_DEFAULT_CPU_MODEL).model
    if (lines.some(cpu => !validateCpuAgainstPolicy(policy, { cpu }, { clusterCapabilities, currentModel }).ok)) kept.cpu = setting('cpu', now.cpu)
  }

  return Object.keys(kept).length > 0 ? kept : null
}

function missingFrom(kept: KeptCpu, config: GuestConfig | null): Record<string, string> | null {
  const gone = Object.keys(kept).filter(key => setting(key, config?.[key]) !== kept[key])
  if (gone.length === 0) return null
  const removed = gone.filter(key => kept[key] === null)
  return {
    ...Object.fromEntries(gone.filter(key => kept[key] !== null).map(key => [key, String(kept[key])])),
    ...(removed.length > 0 ? { delete: removed.join(',') } : {}),
  }
}

/** Runs the Proxmox call that writes the config of a guest, then puts the kept settings back once the task is over. */
export async function keepGuestCpu<T>(kept: KeptCpu | null | undefined, target: PutBackTarget, ask: () => Promise<T>): Promise<T> {
  if (!kept) return ask()
  const free = holds.hold(target.connectionId, target.vmid, kept)
  return askThenPutBack(target, config => missingFrom(kept, config), { label: 'vdc-cpu', free, ask })
}

/** Without these, a setting to take off is given its neutral value; the units have none, their default depends on the host. */
const NEUTRAL: Record<string, string> = { cpulimit: '0', numa: '0', cpu: PVE_DEFAULT_CPU_MODEL }

/** The kept settings as parameters of a restore, which writes them before it starts the guest. */
export function cpuRestoreParams(kept: KeptCpu | null | undefined): Record<string, string> {
  return Object.fromEntries(
    Object.entries(kept ?? {}).map(([key, value]) => [key, value ?? NEUTRAL[key]]).filter(([, value]) => value !== undefined),
  )
}

/** Test seam. */
export const resetCpuHolds = holds.clear
