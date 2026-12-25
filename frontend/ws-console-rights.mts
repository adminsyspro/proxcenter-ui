// Periodic rights check of the consoles ws-proxy carries (roadmap#298).
//
// The app checks the opener's rights when a console opens and hands ws-proxy a
// grant with the connection parameters. Every open console registers its grant
// here; once a minute the grants go, in one call, to the APP_SECRET
// route /api/internal/console-sessions/check, which answers per grant
// `allowed`, `refused` (with a cause) or `unknown`. A refused console is
// closed with code 4012 and a reason the user can read. Nothing else closes
// one: a route that does not answer, answers late or answers an error leaves
// every console open, the next round asks again.
//
// One timer for the whole process, armed only while a console is open, and at
// most one call in flight: the load is one request a minute, whatever the
// number of consoles. A console whose rights go is closed within that minute.

/** What a log line says of anything thrown. */
export const errorText = (err: unknown) => (err instanceof Error ? err.message : err)

/** WebSocket close code of a console closed because its rights were withdrawn. */
export const ACCESS_REVOKED_CODE = 4012
export const CHECK_INTERVAL_MS = 60_000
const CHECK_TIMEOUT_MS = 10_000
/** The route refuses longer lists: they go over several calls. */
export const MAX_GRANTS_PER_CALL = 200

/** Close reasons (a WebSocket reason holds 123 bytes at most). */
export const REASONS: Record<string, string> = {
  account_disabled: 'Access withdrawn: your account was disabled',
  tenant_changed: 'Access withdrawn: your tenant changed or was disabled',
  session_ended: 'Access withdrawn: your ProxCenter session ended',
  enrollment_required: 'Access withdrawn: two-factor enrollment is now required',
  permission_removed: 'Access withdrawn: your permission was removed',
  guest_out_of_scope: 'Access withdrawn: the guest left your virtual datacenter',
  namespace_out_of_scope: 'Access withdrawn: the namespace left your projects',
  pod_access_disabled: 'Access withdrawn: the pod terminal was turned off',
  cluster_removed: 'Access withdrawn: the cluster was removed',
  connection_removed: 'Access withdrawn: the Proxmox connection is no longer available to you',
}

export function revokedReason(cause: unknown): string {
  return typeof cause === 'string' && Object.hasOwn(REASONS, cause) ? REASONS[cause] : 'Access withdrawn'
}

/** What the app hands ws-proxy with a console: goes back to it as is (ConsoleGrant of src/lib/console/rightsCheck.ts). */
export interface ConsoleGrant {
  id: string
  userId?: string
  target?: { kind?: string }
}

export type RevokeListener = (cause?: string) => void

interface CheckAnswer {
  results?: Record<string, { verdict?: string; cause?: string } | null>
}

export interface RightsWatcherOptions {
  /** Resolves to the route's JSON answer, or null when there is none to act on. */
  check: (grants: ConsoleGrant[]) => Promise<unknown>
  log?: Pick<Console, 'log' | 'error'>
  /** `setTimer`/`clearTimer` are seams for the tests. */
  setTimer?: (fn: () => void, ms: number) => NodeJS.Timeout
  clearTimer?: (timer: NodeJS.Timeout) => void
  intervalMs?: number
}

export function createRightsWatcher({ check, log = console, setTimer = setTimeout, clearTimer = clearTimeout, intervalMs = CHECK_INTERVAL_MS }: RightsWatcherOptions) {
  /** By grant id. */
  const consoles = new Map<string, { grant: ConsoleGrant; closers: Set<RevokeListener> }>()
  let timer: NodeJS.Timeout | null = null
  let inFlight = false

  function schedule() {
    if (timer || inFlight || consoles.size === 0) return
    timer = setTimer(() => {
      timer = null
      void round()
    }, intervalMs)
    if (timer && typeof timer.unref === 'function') timer.unref()
  }

  async function ask(grants: ConsoleGrant[]) {
    try {
      return await check(grants)
    } catch (err) {
      log.error('[WS] console rights check unavailable, consoles kept open:', errorText(err))
      return null
    }
  }

  function apply(answer: unknown) {
    if (!answer || typeof answer !== 'object') return
    const { results: given } = answer as CheckAnswer
    const results = given && typeof given === 'object' ? given : {}
    for (const [id, result] of Object.entries(results)) {
      if (!result || result.verdict !== 'refused') continue
      const entry = consoles.get(id)
      if (!entry) continue
      consoles.delete(id)
      log.log(`[WS] console closed, rights withdrawn (${result.cause || 'unknown cause'}): user ${entry.grant.userId}, ${entry.grant.target && entry.grant.target.kind}`)
      for (const close of entry.closers) {
        try { close(result.cause) } catch (err) { log.error('[WS] console close failed:', errorText(err)) }
      }
    }
  }

  async function round() {
    inFlight = true
    try {
      const grants = [...consoles.values()].map(e => e.grant)
      for (let i = 0; i < grants.length; i += MAX_GRANTS_PER_CALL) {
        apply(await ask(grants.slice(i, i + MAX_GRANTS_PER_CALL)))
      }
    } finally {
      inFlight = false
      schedule()
    }
  }

  /**
   * Watches one connection of a console. `close(cause)` ends it. Returns the
   * function to call when the connection ends by itself. A console without a
   * grant (an app older than ws-proxy during a rolling update) is not watched.
   */
  function register(grant: ConsoleGrant | undefined, close: RevokeListener): () => void {
    if (!grant || typeof grant.id !== 'string' || !grant.id) return () => {}
    let entry = consoles.get(grant.id)
    if (!entry) {
      entry = { grant, closers: new Set() }
      consoles.set(grant.id, entry)
    }
    entry.closers.add(close)
    schedule()
    return () => {
      const current = consoles.get(grant.id)
      if (!current) return
      current.closers.delete(close)
      if (current.closers.size === 0) consoles.delete(grant.id)
      if (consoles.size === 0 && timer) {
        clearTimer(timer)
        timer = null
      }
    }
  }

  return {
    register,
    /** For the tests. */
    _round: round,
    get size() { return consoles.size },
  }
}

/** The check against the app: no answer, an error status or a bad body is null. */
export function httpCheck(url: string, headers: Record<string, string>, { fetchImpl = fetch, log = console }: { fetchImpl?: typeof fetch; log?: Pick<Console, 'error'> } = {}) {
  return async (grants: ConsoleGrant[]): Promise<unknown> => {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ grants }),
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    })
    if (!res.ok) {
      log.error(`[WS] console rights check answered HTTP ${res.status}, consoles kept open`)
      return null
    }
    return res.json().catch(() => null)
  }
}
