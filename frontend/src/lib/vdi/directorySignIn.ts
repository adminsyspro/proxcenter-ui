/**
 * Signing in to a stored domain (roadmap#285), for whoever asks in this process:
 * the desktops that join or leave it, and the users who connect.
 *
 * Each try of a wrong password counts towards the lockout of the service account.
 * The sign-ins to a domain follow one another, and one that was refused is not
 * tried again for an hour, unless the domain is saved.
 */
import type { VdiDomain } from '@prisma/client'

import { type Directory, DirectoryError, withDirectory } from './directory'

/** The counter of the lockout is usually cleared within the hour. */
const REFUSED_MS = 60 * 60_000

interface SignIns {
  /** The end of the last sign-in. */
  turn: Promise<unknown>
  /** With the settings of that moment. */
  refused?: { settings: number; until: number }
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
 */
export async function withStoredDirectory<T>(
  domain: VdiDomain, work: (directory: Directory) => Promise<T>, { now = Date.now, signal }: { now?: () => number; signal?: AbortSignal } = {},
): Promise<T> {
  const signIns = signInsOf(domain.id)
  const settings = domain.updatedAt.getTime()
  const assertNotRefused = () => {
    if (signIns.refused?.settings === settings && now() < signIns.refused.until) throw new DirectoryError('ad_bind_refused')
  }

  assertNotRefused()
  return withDirectory(domain, work, {
    signIn: bind => {
      const mine = signIns.turn.then(async () => {
        assertNotRefused()
        signal?.throwIfAborted()
        try {
          return await bind()
        } catch (e) {
          if (e instanceof DirectoryError && e.code === 'ad_bind_refused') signIns.refused = { settings, until: now() + REFUSED_MS }
          throw e
        }
      })
      signIns.turn = mine.catch(() => undefined)
      return mine
    },
  })
}
