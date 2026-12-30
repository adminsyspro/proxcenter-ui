/**
 * NIC firewall flag of a vDC guest (#1539). PVE filters a NIC only when it
 * carries `firewall=1`: the provider's guest rules and the security groups of
 * micro-segmentation apply through it. A vDC tenant sees none of these
 * rules, so the flag stays the provider's: a tenant edit keeps the current
 * value, and a NIC the tenant creates starts filtered.
 */

import { pveFetch, type ProxmoxClientOptions } from '@/lib/proxmox/client'

const NET = /^net\d+$/
const FIREWALL = /^firewall=/

export class NicFirewallLockedError extends Error {
  constructor() {
    super('The firewall of a network interface is managed by your provider')
  }
}

export function nicFirewallOn(raw: unknown): boolean {
  return String(raw ?? '').split(',').some(part => part.trim() === 'firewall=1')
}

/** `raw` with exactly one firewall flag, in place of the first existing one. */
export function withNicFirewall(raw: string, on: boolean): string {
  const parts: string[] = []
  let placed = false
  for (const part of raw.split(',').filter(Boolean)) {
    if (!FIREWALL.test(part.trim())) {
      parts.push(part)
      continue
    }
    if (on && !placed) parts.push('firewall=1')
    placed = true
  }
  if (on && !placed) parts.push('firewall=1')
  return parts.join(',')
}

/**
 * Rewrites every NIC of `body` with the flag the guest already has, or
 * `firewall=1` for a new NIC (`current` is the effective configuration, `{}`
 * on creation). A pending-change revert cannot be rewritten: it is refused
 * when it would move the flag, or when `running` is not known.
 */
export function pinVdcNicFirewall(
  body: Record<string, unknown>,
  current: Record<string, unknown>,
  running?: Record<string, unknown>,
): void {
  for (const key of Object.keys(body)) {
    if (!NET.test(key)) continue
    body[key] = withNicFirewall(String(body[key] ?? ''), expectedFirewall(current, key))
  }

  if (typeof body.revert !== 'string') return
  for (const key of body.revert.split(',').map(k => k.trim()).filter(k => NET.test(k))) {
    if (!running || nicFirewallOn(running[key]) !== nicFirewallOn(current[key])) throw new NicFirewallLockedError()
  }
}

/** The flag a NIC must carry: the one `current` gives it, on for a NIC it lacks. */
function expectedFirewall(current: Record<string, unknown>, key: string): boolean {
  return current[key] === undefined ? true : nicFirewallOn(current[key])
}

/**
 * The NICs of `config` whose flag is not the one `current` sets (on for a NIC
 * `current` lacks), rewritten with it. Empty when every NIC is as it must be.
 */
export function nicFirewallDrift(config: Record<string, unknown>, current: Record<string, unknown>): Record<string, string> {
  const drift: Record<string, string> = {}
  for (const [key, value] of Object.entries(config ?? {})) {
    if (!NET.test(key)) continue
    const on = expectedFirewall(current, key)
    if (nicFirewallOn(value) !== on) drift[key] = withNicFirewall(String(value ?? ''), on)
  }
  return drift
}

/**
 * Turns the firewall on for every NIC of a guest a vDC tenant restored: the
 * archive brings back its own flags, and the restored guest is a new guest
 * of the vDC. Best effort, after the restore task: a failure is logged.
 */
export async function filterRestoredNics(conn: ProxmoxClientOptions, configPath: string, logTag: string): Promise<void> {
  try {
    const config = await pveFetch<Record<string, unknown>>(conn, configPath)
    const drift = nicFirewallDrift(config, {})
    if (Object.keys(drift).length === 0) return
    await pveFetch(conn, configPath, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(drift).toString(),
    })
  } catch (err: any) {
    console.error(`${logTag} NIC firewall not restored: ${String(err?.message ?? err).replace(/[\r\n]/g, ' ')}`)
  }
}
