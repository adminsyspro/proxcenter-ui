// GET and PUT /broker/v1/me/preferences (roadmap#285): the portal user's own
// settings, stored on the VdiUser. Favorites are pool ids, shown only while the
// user is still entitled to the pool. Personal settings: not audited.
import type { Prisma } from '@prisma/client'

import { prisma } from '@/lib/db/prisma'
import { isUserGranted, requireBrokerCall } from '@/lib/vdi/broker/guard'
import { brokerData, brokerError } from '@/lib/vdi/broker/http'
import { MAX_FAVORITES, MAX_PREFERENCES_BYTES, PreferencesRequest } from '@/lib/vdi/broker/schemas'
import { entitledPools } from '@/lib/vdi/entitlements'
import type { VdiPrincipal } from '@/lib/vdi/principal'

export const runtime = 'nodejs'

type Prefs = ReturnType<typeof PreferencesRequest.parse>
/** What is stored always has the settings a portal may leave out. */
type StoredPrefs = Prefs & Required<Pick<Prefs, 'highResolution' | 'autoConnect' | 'keyboardLayout'>>

const DEFAULTS = { version: 1, favorites: [], view: 'detailed', theme: 'system', locale: null, highResolution: false, autoConnect: false, keyboardLayout: null } as const

/** Favorites of pools the user may still use, in their order. */
async function entitledFavorites(principal: VdiPrincipal, favorites: string[]): Promise<string[]> {
  if (favorites.length === 0) return []
  const ids = new Set((await entitledPools(principal)).map(p => p.id))
  return favorites.filter(id => ids.has(id))
}

export async function GET(req: Request) {
  const res = await requireBrokerCall(req, { user: true })
  if (!isUserGranted(res)) return res.denied ?? brokerError('internal_error', 500)
  const { principal, vdiUser } = res

  // As a request: what was stored may have a setting that is gone since.
  const parsed = PreferencesRequest.safeParse(vdiUser.preferences)
  if (!parsed.success) return brokerData(DEFAULTS)
  return brokerData({ ...parsed.data, highResolution: parsed.data.highResolution ?? false, autoConnect: parsed.data.autoConnect ?? false, keyboardLayout: parsed.data.keyboardLayout ?? null, favorites: await entitledFavorites(principal, parsed.data.favorites) })
}

export async function PUT(req: Request) {
  const res = await requireBrokerCall(req, { user: true, limit: 'preferences' })
  if (!isUserGranted(res)) return res.denied ?? brokerError('internal_error', 500)
  const { principal, vdiUser } = res

  const text = await req.text().catch(() => '')
  if (Buffer.byteLength(text) > MAX_PREFERENCES_BYTES) return brokerError('preferences_too_large', 413)
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return brokerError('invalid_input', 400)
  }
  const favorites = (raw as { favorites?: unknown } | null)?.favorites
  if (Array.isArray(favorites) && favorites.length > MAX_FAVORITES) return brokerError('too_many_favorites', 400)
  const parsed = PreferencesRequest.safeParse(raw)
  if (!parsed.success) return brokerError('invalid_input', 400)

  const stored: StoredPrefs = {
    ...parsed.data,
    highResolution: parsed.data.highResolution ?? false,
    autoConnect: parsed.data.autoConnect ?? false,
    keyboardLayout: parsed.data.keyboardLayout ?? null,
    favorites: await entitledFavorites(principal, parsed.data.favorites),
  }
  await prisma.vdiUser.update({ where: { id: vdiUser.id }, data: { preferences: stored as Prisma.InputJsonObject } })
  return brokerData(stored)
}
