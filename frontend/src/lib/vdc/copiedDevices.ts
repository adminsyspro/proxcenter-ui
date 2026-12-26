// src/lib/vdc/copiedDevices.ts
// A rollback, a restore and a clone write a whole configuration, past the
// options a vDC tenant may set itself (guestParams): a device of the host the
// provider attached once, then took back, would return with it.
import { NextResponse } from 'next/server'

import { tenantAddsGpu } from '@/lib/gpu/vdcGuard'

import { DEVICE_KEYS } from './guestParams'

/** Options that reach the host, with the form that does not. */
const HOST_LINES: Record<'qemu' | 'lxc', Array<[RegExp, RegExp]>> = {
  qemu: [[/^args$/, /^$/], ...DEVICE_KEYS],
  lxc: [[/^dev\d+$/, /^$/], [/^mp\d+$/, /^[^/]/]],
}

/** The options of `source` that reach the host and that `now`, the guest it is written over, does not carry as they are. */
function hostLines(type: 'qemu' | 'lxc', source: Record<string, unknown>, now: Record<string, unknown>): Array<[string, unknown]> {
  return Object.entries(source).filter(([key, value]) => {
    if (value === undefined || value === null || now[key] === value) return false
    const line = HOST_LINES[type].find(([keyRe]) => keyRe.test(key))
    return !!line && !line[1].test(String(value).trim())
  })
}

/**
 * The refusal of a configuration that hands a guest of a vDC a device of the
 * host it does not have now, null when there is none. With `gpuNode`, a GPU is
 * left to the contingent check of the caller, and so is what may be one.
 */
export async function copiedDeviceRefusal(c: {
  connectionId: string
  type: 'qemu' | 'lxc'
  source: Record<string, unknown>
  now?: Record<string, unknown> | null
  gpuNode?: string
}): Promise<Response | null> {
  for (const [key, value] of hostLines(c.type, c.source, c.now ?? {})) {
    if (c.gpuNode && key.startsWith('hostpci') && await tenantAddsGpu(c.connectionId, c.gpuNode, { [key]: value }, {}) !== 'none') continue
    return NextResponse.json({ error: `${key}: a device of the host is attached by your provider, and this would attach one.` }, { status: 403 })
  }
  return null
}
