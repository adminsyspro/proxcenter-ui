/**
 * Whether the domains can be used, as this process last saw it (roadmap#285): for the
 * provider to know that a password has expired, or that a directory is off, before the
 * users call.
 *
 * Nothing here asks a directory: the sign-ins of the desktops and of the users say what
 * they met. And nothing of it goes in the row of the domain: any write there counts as a
 * change of its settings, has a refused password tried again, and in the end locks the
 * account (directorySignIn.ts). Lost on a restart, and each process has its own; what
 * lasts is the journal, with one row for each time a domain stops working, one more if
 * another process finds out too.
 */
import type { VdiDomain } from '@prisma/client'

import { audit } from '@/lib/audit'
import { DEFAULT_TENANT_ID } from '@/lib/tenant/constants'

import type { DirectoryError } from './directory'

export type DomainTroubleCode = 'ad_bind_refused' | 'ad_account_locked' | 'ad_unreachable' | 'ad_certificate'

export type DomainState = {
  /** Controllers that were silent, or whose certificate was refused, while another may do. */
  unusable: string[]
} & (
  | { status: 'unknown' }
  /** `at`: the last sign-in. */
  | { status: 'ok'; at: string }
  /** `at`: the last try. */
  | { status: 'trouble'; code: DomainTroubleCode; since: string; at: string }
)

/** A silence nobody has met again for that long is dropped once another controller answers: that one is asked first. */
const STALE_MS = 15 * 60_000

type Trouble = { code: DomainTroubleCode; since: number }

interface Seen {
  /** The settings all this was seen with. */
  settings: number
  triedAt: number
  signedInAt?: number
  refused?: Trouble
  down: Map<string, Trouble & { at: number }>
  /** The outage under way is in the journal. */
  told?: boolean
}

// On globalThis: the reconciler and the routes may each have their own copy of this module.
const KEY = Symbol.for('proxcenter.vdiDomainStates')
const g = globalThis as unknown as Record<symbol, Map<string, Seen> | undefined>
const domains = g[KEY] ?? (g[KEY] = new Map<string, Seen>())

type Known = Pick<VdiDomain, 'id' | 'updatedAt' | 'controllers'>

/** None of its controllers can be used: a certificate to look at says more than a silence. */
function outage(domain: Known, { down }: Seen): Trouble | null {
  const all = domain.controllers.map(c => down.get(c))
  if (!all.every(t => t !== undefined)) return null
  return { code: all.some(t => t.code === 'ad_certificate') ? 'ad_certificate' : 'ad_unreachable', since: Math.max(...all.map(t => t.since)) }
}

function journal(domain: Known & Pick<VdiDomain, 'name'>, code: DomainTroubleCode, controllers: string[]) {
  // Nobody waits for it: a user is connecting.
  audit({
    action: 'vdi.domain.unavailable', category: 'vdi', tenantId: DEFAULT_TENANT_ID, resourceType: 'vdi_domain', resourceId: domain.id, resourceName: domain.name,
    status: 'failure', errorMessage: code, details: { controllers },
  }).catch(e => console.error(`[vdi] domain ${domain.id} cannot be used (${code}), and the audit log could not be written:`, e instanceof Error ? e.message : e))
}

/** What came of asking a controller of a stored domain: signed in, or why not. Null: the password could not even be read. */
export function noteTried(domain: Known & Pick<VdiDomain, 'name'>, controller: string | null, error: DirectoryError | null, now: number): void {
  const settings = domain.updatedAt.getTime()
  let seen = domains.get(domain.id)
  // A call that began before the domain was saved.
  if (seen && seen.settings > settings) return
  if (seen?.settings !== settings) domains.set(domain.id, seen = { settings, triedAt: now, down: new Map() })
  seen.triedAt = now

  if (controller && (error?.code === 'ad_unreachable' || error?.code === 'ad_certificate')) {
    seen.down.set(controller, { code: error.code, since: seen.down.get(controller)?.since ?? now, at: now })
    const all = outage(domain, seen)
    if (all && !seen.told) journal(domain, all.code, domain.controllers)
    if (all) seen.told = true
    return
  }
  if (controller) {
    // It answered.
    seen.down.delete(controller)
    for (const [other, { at }] of seen.down) if (at < now - STALE_MS) seen.down.delete(other)
    seen.told = false
  }
  if (!error) {
    seen.refused = undefined
    seen.signedInAt = now
    return
  }
  const code = error.locked ? 'ad_account_locked' : 'ad_bind_refused'
  if (seen.refused?.code !== code) journal(domain, code, controller ? [controller] : [])
  seen.refused = { code, since: seen.refused?.since ?? now }
}

const iso = (ms: number) => new Date(ms).toISOString()

export function domainState(domain: Known): DomainState {
  const seen = domains.get(domain.id)
  if (seen?.settings !== domain.updatedAt.getTime()) return { status: 'unknown', unusable: [] }
  const trouble = outage(domain, seen) ?? seen.refused
  if (trouble) return { status: 'trouble', code: trouble.code, since: iso(trouble.since), at: iso(seen.triedAt), unusable: [] }
  const unusable = domain.controllers.filter(c => seen.down.has(c))
  return seen.signedInAt === undefined ? { status: 'unknown', unusable } : { status: 'ok', at: iso(seen.signedInAt), unusable }
}
