/**
 * Gate of every /broker/v1 route (roadmap#285). The requests come from the
 * broker listener, already signature-verified, with the listener's internal
 * token and the identity it verified (x-pxc-broker-identity).
 *
 * Order: internal token (404), portal (401 unknown_portal), licence, fail
 * closed (403 feature_required), portal rate, then for any call that names a
 * user: its realm (401 not_resolved) attached to the portal (403
 * realm_not_served), then for a route that acts for that user: realm and
 * VdiUser (401 not_resolved, 403 user_disabled), browser session (401
 * not_resolved once signed out), user rate.
 * Errors are bare codes. Rates are per process (see rateLimit.ts).
 */
import { timingSafeEqual } from 'node:crypto'

import type { VdiUser } from '@prisma/client'
import { NextResponse } from 'next/server'

import { hasServerFeature } from '@/lib/auth/requireEnterprise'
import { prisma } from '@/lib/db/prisma'
import { Features } from '@/lib/license/features'
import type { VdiPrincipal } from '@/lib/vdi/principal'

import { brokerInternalToken } from './internalToken'
import { refundToken, takeToken, type RateRule } from './rateLimit'

/** `session`: what the portal calls the browser session, once there is one. */
export type BrokerUsr = { realm: string; sub: string; session?: string }
export type BrokerCall = {
  portalId: string
  ip: string
  ua: string
  usr: BrokerUsr | null
  /** The portal's version header as the listener forwarded it (64 chars max), bookkeeping only. */
  version?: string | null
}
export type BrokerLimit = 'connect' | 'launch' | 'power' | 'preferences'

/**
 * allowUnlicensed is for `status` alone: valid only with user: false and no
 * limit. The licence is still evaluated and returned as `licensed`; the token,
 * the portal and the portal rate are checked as for any route.
 */
export type BrokerGuardOptions =
  | {
      /** The route acts for the user of the usr claim. */
      user: true
      /** It only ends something: a browser session that was signed out may still call it. */
      signedOut?: boolean
      limit?: BrokerLimit
      allowUnlicensed?: never
    }
  | { user: false; signedOut?: never; limit?: BrokerLimit; allowUnlicensed?: false }
  | { user: false; signedOut?: never; allowUnlicensed: true; limit?: never }

export type BrokerGranted = {
  denied: null
  call: BrokerCall
  principal: VdiPrincipal | null
  vdiUser: VdiUser | null
  /** False only when allowUnlicensed let an unlicensed call through. */
  licensed: boolean
}
/** Narrow with isGranted(res): `res.denied` does not narrow without strictNullChecks. */
export type BrokerAccess = { denied: Response } | BrokerGranted

export function isGranted(res: BrokerAccess): res is BrokerGranted {
  return res.denied === null
}

/** A grant for a route called with `user: true`: it carries the VdiUser. */
export type BrokerUserGranted = BrokerGranted & { principal: VdiPrincipal; vdiUser: VdiUser }

/** isGranted for a `user: true` route, narrowing principal and vdiUser to non-null. */
export function isUserGranted(res: BrokerAccess): res is BrokerUserGranted {
  return isGranted(res) && res.principal !== null && res.vdiUser !== null
}

const PORTAL_RULE: RateRule = { capacity: 100, refillPerS: 100 }
const USER_RULES: Record<BrokerLimit, RateRule> = {
  connect: { capacity: 10, refillPerS: 10 / 60 },
  launch: { capacity: 30, refillPerS: 30 / 60 },
  power: { capacity: 6, refillPerS: 6 / 60 },
  preferences: { capacity: 30, refillPerS: 30 / 60 },
}

/**
 * `desktop_starting` answers of one user: every 5 s for 3 min makes 36, twice in
 * a row 72. Filled in an hour, so that a guest that keeps its agent silent is
 * not asked for ever.
 */
const STARTING_RULE: RateRule = { capacity: 80, refillPerS: 80 / 3600 }

/**
 * Counts a connect the portal has to repeat, the desktop still starting, on a
 * bucket of its own and gives back its `connect` token. Refused once that
 * bucket is empty: the connect token stays spent.
 */
export function takeStartingToken(vdiUserId: string): ReturnType<typeof takeToken> {
  const taken = takeToken(`user:${vdiUserId}:starting`, STARTING_RULE)
  if (taken.ok) refundToken(`user:${vdiUserId}:connect`, USER_RULES.connect)
  return taken
}

const LAST_SEEN_EVERY_MS = 60_000

const lastSeen = new Map<string, number>()

export function _resetGuard(): void {
  lastSeen.clear()
}

function code(error: string, status: number, headers?: Record<string, string>): Response {
  return NextResponse.json({ error }, { status, headers })
}

function limited(retryAfterS: number): Response {
  return code('rate_limited', 429, { 'Retry-After': String(retryAfterS) })
}

function tokenMatches(given: string | null): boolean {
  const expected = brokerInternalToken()
  if (!expected || !given) return false
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** The identity the listener verified; null when absent or malformed. */
function parseIdentity(header: string | null): BrokerCall | null {
  if (!header) return null
  try {
    const v: unknown = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'))
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null
    const o = v as Record<string, unknown>
    if (typeof o.portalId !== 'string' || !o.portalId) return null
    if (typeof o.ip !== 'string' || typeof o.ua !== 'string') return null
    let usr: BrokerUsr | null = null
    if (o.usr !== null && o.usr !== undefined) {
      const u = o.usr as Record<string, unknown>
      if (typeof u !== 'object' || typeof u.realm !== 'string' || typeof u.sub !== 'string' || !u.realm || !u.sub) return null
      if (u.session !== undefined && (typeof u.session !== 'string' || !u.session)) return null
      usr = { realm: u.realm, sub: u.sub, ...(u.session ? { session: u.session as string } : {}) }
    }
    const version = typeof o.version === 'string' && o.version ? o.version.slice(0, 64) : null
    return { portalId: o.portalId, ip: o.ip, ua: o.ua, usr, version }
  } catch {
    return null
  }
}

async function licensed(): Promise<boolean> {
  try {
    return (await hasServerFeature(Features.VDI)) === true
  } catch {
    return false
  }
}

async function touchPortal(portalId: string, version: string | null): Promise<void> {
  const now = Date.now()
  const last = lastSeen.get(portalId)
  if (last !== undefined && now - last < LAST_SEEN_EVERY_MS) return
  lastSeen.set(portalId, now)
  try {
    await prisma.vdiPortal.update({
      where: { id: portalId },
      data: { lastSeenAt: new Date(now), ...(version ? { lastVersion: version.slice(0, 64) } : {}) },
    })
  } catch {
    // Bookkeeping only: never fails a request.
  }
}

export async function requireBrokerCall(req: Request, options: BrokerGuardOptions): Promise<BrokerAccess> {
  // Loose view: the union already forbids the bad combinations at compile time.
  const opts: { user: boolean; signedOut?: boolean; limit?: BrokerLimit; allowUnlicensed?: boolean } = options
  // Programming error caught at compile time; refused at run time too.
  if (opts.allowUnlicensed && (opts.user || opts.limit)) return { denied: code('internal_error', 500) }

  if (!tokenMatches(req.headers.get('x-pxc-broker-token'))) return { denied: new Response(null, { status: 404 }) }

  const call = parseIdentity(req.headers.get('x-pxc-broker-identity'))
  if (!call) return { denied: code('unknown_portal', 401) }

  const portal = await prisma.vdiPortal.findUnique({ where: { id: call.portalId }, select: { id: true, enabled: true } })
  if (!portal || !portal.enabled) return { denied: code('unknown_portal', 401) }
  await touchPortal(portal.id, call.version ?? null)

  const isLicensed = await licensed()
  if (!isLicensed && !opts.allowUnlicensed) return { denied: code('feature_required', 403) }

  const portalRate = takeToken(`portal:${portal.id}`, PORTAL_RULE)
  if (portalRate.ok === false) return { denied: limited(portalRate.retryAfterS) }

  const realm = call.usr
    ? await prisma.vdiRealm.findUnique({ where: { id: call.usr.realm }, select: { enabled: true, portals: { where: { portalId: portal.id }, select: { portalId: true } } } })
    : null
  if (call.usr && !realm) return { denied: code('not_resolved', 401) }
  if (realm && realm.portals.length === 0) return { denied: code('realm_not_served', 403) }

  if (!opts.user) return { denied: null, call, principal: null, vdiUser: null, licensed: isLicensed }

  if (!call.usr || !realm) return { denied: code('not_resolved', 401) }
  if (!realm.enabled) return { denied: code('user_disabled', 403) }
  const vdiUser = await prisma.vdiUser.findUnique({ where: { realmId_subject: { realmId: call.usr.realm, subject: call.usr.sub } } })
  if (!vdiUser) return { denied: code('not_resolved', 401) }
  if (vdiUser.disabled) return { denied: code('user_disabled', 403) }
  if (call.usr.session && !opts.signedOut && (await prisma.vdiSignedOutSession.findUnique({ where: { id: call.usr.session }, select: { id: true } }))) return { denied: code('not_resolved', 401) }

  if (opts.limit) {
    const r = takeToken(`user:${vdiUser.id}:${opts.limit}`, USER_RULES[opts.limit])
    if (r.ok === false) return { denied: limited(r.retryAfterS) }
  }

  return {
    denied: null,
    call,
    principal: { vdiUserId: vdiUser.id, tenantId: vdiUser.tenantId, realmId: vdiUser.realmId, groups: vdiUser.groups },
    vdiUser,
    licensed: isLicensed,
  }
}
