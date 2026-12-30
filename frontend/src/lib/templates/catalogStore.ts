// src/lib/templates/catalogStore.ts
//
// Server-only view of the cloud image catalog. The embedded document
// (src/data/cloudImages.json) is the floor; a copy of the same document
// fetched from the public repo (or a mirror) is stored in the settings table
// and served instead when it validates. Listing = remote else embedded;
// slug resolution = remote then embedded, so retired slugs keep resolving.
//
// Do not import this from client components: it reaches Prisma through
// @/lib/db/settings.

import { APP_VERSION } from '@/config/version'
import { getSetting, setSetting } from '@/lib/db/settings'
import { isOfflineMode } from '@/lib/offline'
import { DEFAULT_TENANT_ID } from '@/lib/tenant/constants'

import { readCatalogBuilds } from './catalogBuilds'
import { restrictToTrustedHosts } from './catalogTrust'
import {
  diffCatalogs,
  findImageBySlug,
  parseCatalogPayload,
  type CatalogDiff,
  type CatalogMeta,
  type CatalogRefreshResult,
  type CloudImageCatalog,
} from './catalogSchema'
import { CLOUD_IMAGES, EMBEDDED_CATALOG, type CatalogVendor, type CloudImage } from './cloudImages'

export const CATALOG_REMOTE_SETTING_KEY = 'templates.catalog.remote'
export const CATALOG_STATUS_SETTING_KEY = 'templates.catalog.status'
export const CATALOG_NODE_TLS_SETTING_KEY = 'templates.catalog.nodeTlsVerify'
export const DEFAULT_CATALOG_URL =
  'https://raw.githubusercontent.com/adminsyspro/proxcenter-ui/main/frontend/src/data/cloudImages.json'
export const CATALOG_FETCH_TIMEOUT_MS = 15_000
export const CATALOG_MAX_BYTES = 1_048_576

export interface StoredRemoteCatalog {
  url: string
  etag: string | null
  fetchedAt: string
  catalog: CloudImageCatalog
}

export interface StoredCatalogStatus {
  lastCheckedAt: string
  lastResult: CatalogRefreshResult
  lastError: string | null
}

export interface EffectiveCatalog {
  images: CloudImage[]
  vendors: CatalogVendor[]
  meta: CatalogMeta
}

export interface RefreshOutcome extends CatalogDiff {
  result: CatalogRefreshResult
  error: string | null
  /** Slugs of the remote entries set aside by the trusted-host bound. */
  rejected?: string[]
}

/**
 * A catalog is taken as is only when it comes from the mirror the operator
 * configured on this host (TEMPLATE_CATALOG_URL). The default source is a
 * file on a public branch: it is bound to the hosts the build already names
 * (catalogTrust). `fetchedFrom` is the URL the payload was read from.
 */
function boundCatalog(catalog: CloudImageCatalog, fetchedFrom: string, env: EnvLike = process.env): { catalog: CloudImageCatalog; rejected: string[] } {
  const configured = resolveCatalogUrl(env)
  if (configured !== DEFAULT_CATALOG_URL && fetchedFrom === configured) return { catalog, rejected: [] }

  return restrictToTrustedHosts(catalog, EMBEDDED_CATALOG)
}

/** process.env or a plain object standing in for it in tests. */
export type EnvLike = Record<string, string | undefined>

export interface RefreshOptions {
  fetchImpl?: typeof fetch
  now?: () => Date
  env?: EnvLike
}

export function resolveCatalogUrl(env: EnvLike = process.env): string {
  const override = (env.TEMPLATE_CATALOG_URL ?? '').trim()
  return override || DEFAULT_CATALOG_URL
}

export function isCatalogAutoUpdateEnabled(env: EnvLike = process.env): boolean {
  if (isOfflineMode(env)) return false
  const raw = (env.TEMPLATE_CATALOG_AUTO_UPDATE ?? '').trim().toLowerCase()
  return !(raw === 'false' || raw === '0' || raw === 'no' || raw === 'off')
}

/**
 * Read the stored remote payload, re-validating it: the settings row could
 * have been written by an older or newer ProxCenter, or edited by hand.
 */
async function readStoredRemote(): Promise<StoredRemoteCatalog | null> {
  const stored = await getSetting<StoredRemoteCatalog>(CATALOG_REMOTE_SETTING_KEY, DEFAULT_TENANT_ID)
  if (!stored || typeof stored !== 'object') return null
  const parsed = parseCatalogPayload(stored.catalog)
  if (!parsed.ok) return null
  const url = typeof stored.url === 'string' ? stored.url : DEFAULT_CATALOG_URL
  return {
    url,
    etag: typeof stored.etag === 'string' ? stored.etag : null,
    fetchedAt: typeof stored.fetchedAt === 'string' ? stored.fetchedAt : '',
    // Bound again on every read: the row may predate the bound, or have been
    // written by hand.
    catalog: boundCatalog(parsed.catalog, url).catalog,
  }
}

/**
 * Whether the Proxmox nodes verify the certificate of the server a catalog
 * image comes from. On unless the provider turned it off: a site whose nodes
 * sit behind a proxy that re-signs TLS, without its authority in their trust
 * store, cannot download anything otherwise. The checksum the vendor
 * publishes is enforced either way.
 */
export async function getCatalogNodeTlsVerify(): Promise<boolean> {
  const stored = await getSetting<{ verify?: unknown }>(CATALOG_NODE_TLS_SETTING_KEY, DEFAULT_TENANT_ID)

  return !(stored && typeof stored === 'object' && stored.verify === false)
}

export async function setCatalogNodeTlsVerify(verify: boolean): Promise<void> {
  await setSetting(CATALOG_NODE_TLS_SETTING_KEY, DEFAULT_TENANT_ID, { verify })
}

async function readStatus(): Promise<StoredCatalogStatus | null> {
  const status = await getSetting<StoredCatalogStatus>(CATALOG_STATUS_SETTING_KEY, DEFAULT_TENANT_ID)
  return status && typeof status === 'object' ? status : null
}

export async function getEffectiveCatalog(): Promise<EffectiveCatalog> {
  const [remote, status, builds, nodeTlsVerify] = await Promise.all([readStoredRemote(), readStatus(), readCatalogBuilds(), getCatalogNodeTlsVerify()])
  const source: CatalogMeta['source'] = remote ? 'remote' : 'embedded'
  const catalog = remote?.catalog ?? EMBEDDED_CATALOG

  // The catalog document names a series ("Debian 13"); the build identity of
  // the file behind its rolling URL is probed separately and merged here, so
  // an image the probe never reached is served exactly as before.
  const images = catalog.images.map(img => {
    const build = builds[img.slug]

    return build ? { ...img, buildDate: build.buildDate, release: build.release } : img
  })

  return {
    images,
    vendors: catalog.vendors,
    meta: {
      source,
      catalogUpdatedAt: catalog.updatedAt,
      fetchedAt: remote?.fetchedAt || null,
      lastCheckedAt: status?.lastCheckedAt ?? null,
      lastResult: status?.lastResult ?? null,
      lastError: status?.lastError ?? null,
      url: resolveCatalogUrl(),
      autoUpdate: isCatalogAutoUpdateEnabled(),
      nodeTlsVerify,
    },
  }
}

/** Built-in image by slug: remote catalog first, embedded list second. */
export async function resolveBuiltInImage(slug: string): Promise<CloudImage | undefined> {
  const remote = await readStoredRemote()
  return findImageBySlug(remote?.catalog ?? null, CLOUD_IMAGES, slug)
}

class RefreshError extends Error {}

/**
 * undici reports every network failure as a bare "fetch failed" TypeError and
 * keeps the useful part (ECONNREFUSED, ENOTFOUND, certificate errors) in
 * `cause`. Surface it, the message is what the admin reads in the toast.
 */
function describeError(err: unknown): string {
  if (!(err instanceof Error)) return String(err)
  const cause = (err as { cause?: unknown }).cause
  if (cause && typeof cause === 'object') {
    const code = (cause as { code?: unknown }).code
    const causeMessage = (cause as { message?: unknown }).message
    const detail = typeof code === 'string' ? code : typeof causeMessage === 'string' ? causeMessage : null
    if (detail && !err.message.includes(detail)) return `${err.message} (${detail})`
  }
  return err.message
}

async function fetchCatalogDocument(
  url: string,
  etag: string | null,
  fetchImpl: typeof fetch,
): Promise<{ status: 304 } | { status: 200; etag: string | null; catalog: CloudImageCatalog }> {
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': `ProxCenter/${APP_VERSION}`,
  }
  if (etag) headers['If-None-Match'] = etag

  const res = await fetchImpl(url, {
    method: 'GET',
    headers,
    cache: 'no-store',
    redirect: 'follow',
    signal: AbortSignal.timeout(CATALOG_FETCH_TIMEOUT_MS),
  })

  if (res.status === 304) return { status: 304 }
  if (!res.ok) throw new RefreshError(`HTTP ${res.status} from ${url}`)

  const declared = Number(res.headers.get('content-length') ?? '0')
  if (declared > CATALOG_MAX_BYTES) throw new RefreshError(`catalog body too large (${declared} bytes)`)
  const text = await res.text()
  if (text.length > CATALOG_MAX_BYTES) throw new RefreshError(`catalog body too large (${text.length} bytes)`)

  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    throw new RefreshError('catalog body is not valid JSON')
  }
  const parsed = parseCatalogPayload(json)
  if (!parsed.ok) throw new RefreshError(parsed.error)

  return { status: 200, etag: res.headers.get('etag'), catalog: parsed.catalog }
}

/**
 * Fetch the remote catalog and persist it when it validates. Never throws:
 * every failure path records the error in the status row and returns
 * `result: 'error'` so callers (the timer and the manual route) share one
 * contract. The previously stored payload is never touched on failure.
 */
export async function refreshRemoteCatalog(opts: RefreshOptions = {}): Promise<RefreshOutcome> {
  const fetchImpl = opts.fetchImpl ?? fetch
  const now = opts.now ?? (() => new Date())
  const url = resolveCatalogUrl(opts.env ?? process.env)
  const checkedAt = now().toISOString()
  const empty: CatalogDiff = { added: [], updated: [], removed: [] }

  const writeStatus = async (lastResult: CatalogRefreshResult, lastError: string | null) => {
    const status: StoredCatalogStatus = { lastCheckedAt: checkedAt, lastResult, lastError }
    await setSetting(CATALOG_STATUS_SETTING_KEY, DEFAULT_TENANT_ID, status)
  }

  try {
    const previous = await readStoredRemote()
    // Only reuse the ETag when it was issued for the same URL.
    const etag = previous && previous.url === url ? previous.etag : null
    const fetched = await fetchCatalogDocument(url, etag, fetchImpl)

    if (fetched.status === 304) {
      await writeStatus('unchanged', null)
      return { result: 'unchanged', ...empty, error: null }
    }

    const bound = boundCatalog(fetched.catalog, url, opts.env ?? process.env)
    if (bound.rejected.length > 0) {
      console.warn(`[catalog] ${bound.rejected.length} remote image(s) set aside, their download host is not one this version ships with: ${bound.rejected.join(', ')}`)
    }
    const diff = diffCatalogs(previous?.catalog ?? EMBEDDED_CATALOG, bound.catalog)
    const changed = diff.added.length + diff.updated.length + diff.removed.length > 0
      || previous?.catalog.updatedAt !== bound.catalog.updatedAt
      || !previous

    const stored: StoredRemoteCatalog = {
      url,
      etag: fetched.etag,
      fetchedAt: changed ? checkedAt : previous!.fetchedAt,
      catalog: bound.catalog,
    }
    await setSetting(CATALOG_REMOTE_SETTING_KEY, DEFAULT_TENANT_ID, stored)
    const result: CatalogRefreshResult = changed ? 'updated' : 'unchanged'
    await writeStatus(result, null)
    return { result, ...diff, error: null, rejected: bound.rejected }
  } catch (err) {
    const message = describeError(err)
    try {
      await writeStatus('error', message)
    } catch (statusErr) {
      console.error('[catalog] failed to record refresh status:', statusErr)
    }
    return { result: 'error', ...empty, error: message }
  }
}
