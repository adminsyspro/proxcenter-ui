/**
 * Signing in to a stored domain (roadmap#285), for whoever asks in this process:
 * the desktops that join or leave it, and the users who connect.
 *
 * Each try of a wrong password counts towards the lockout of the service account.
 * The sign-ins to a domain follow one another, and one that was refused is not
 * tried again for an hour, 5 minutes if the account is locked, unless the domain is
 * saved.
 *
 * A controller that was silent is asked after the others for a few minutes: whoever
 * connects has no time to wait for it first.
 */
import type { VdiDomain } from '@prisma/client'

import { type Directory, DirectoryError, withDirectory } from './directory'
import { noteTried } from './domainState'

/** The counter of the lockout is usually cleared within the hour. */
const REFUSED_MS = 60 * 60_000
/** An account that is locked opens again by itself, or by an administrator who changes nothing here. */
const LOCKED_MS = 5 * 60_000
const SILENT_MS = 5 * 60_000

interface SignIns {
  /** The end of the last sign-in. */
  turn: Promise<unknown>
  /** With the settings of that moment. */
  refused?: { settings: number; until: number }
  /** Until when each controller that was silent is asked last, with the settings of that moment. */
  silent?: { settings: number; until: Map<string, number> }
}

// On globalThis: the reconciler and the routes may each have their own copy of this module.
const KEY = Symbol.for('proxcenter.vdiSignIns')
const g = globalThis as unknown as Record<symbol, Map<string, SignIns> | undefined>
const domains = g[KEY] ?? (g[KEY] = new Map<string, SignIns>())

function signInsOf(domainId: string): SignIns {
  const known = domains.get(domainId) ?? { turn: Promise.resolve() }
  domains.set(domainId, known)
  return known
}

/**
 * `withDirectory` for a domain as it is stored. Only the sign-ins wait for each
 * other, not what is done once signed in. Nobody is signed in once `signal` fired.
 * `controllers`: those of the domain to ask, all of them unless told otherwise. What
 * each one came to is what the provider sees of the domain (domainState.ts).
 */
export async function withStoredDirectory<T>(
  domain: VdiDomain, work: (directory: Directory) => Promise<T>, { now = Date.now, signal, controllers: asked = domain.controllers }: { now?: () => number; signal?: AbortSignal; controllers?: string[] } = {},
): Promise<T> {
  const signIns = signInsOf(domain.id)
  const settings = domain.updatedAt.getTime()
  const assertNotRefused = () => {
    if (signIns.refused?.settings === settings && now() < signIns.refused.until) throw new DirectoryError('ad_bind_refused')
  }

  assertNotRefused()
  if (signIns.silent?.settings !== settings) signIns.silent = { settings, until: new Map() }
  const silent = signIns.silent.until
  const start = now()
  const last = (controller: string) => start < (silent.get(controller) ?? 0)
  const controllers = [...asked.filter(c => !last(c)), ...asked.filter(last)]
  return withDirectory({ ...domain, controllers }, work, {
    onTried: (controller, error) => {
      if (error?.code === 'ad_unreachable') silent.set(controller, now() + SILENT_MS)
      noteTried(domain, controller, error, now())
    },
    signIn: bind => {
      const mine = signIns.turn.then(async () => {
        assertNotRefused()
        signal?.throwIfAborted()
        try {
          return await bind()
        } catch (e) {
          if (e instanceof DirectoryError && e.code === 'ad_bind_refused') signIns.refused = { settings, until: now() + (e.locked ? LOCKED_MS : REFUSED_MS) }
          throw e
        }
      })
      signIns.turn = mine.catch(() => undefined)
      return mine
    },
  }).catch(e => {
    // A password that cannot be read is sent to nobody, and so remembered nowhere.
    if (e instanceof DirectoryError && e.code === 'ad_bind_refused' && signIns.refused?.settings !== settings) noteTried(domain, null, e, now())
    throw e
  })
}
