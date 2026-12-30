'use client'

import { useEffect, useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'

import { useRBAC } from '@/contexts/RBACContext'
import { useTenant } from '@/contexts/TenantContext'
import { useToast } from '@/contexts/ToastContext'
import type { CatalogMeta } from '@/lib/templates/catalogSchema'
import type { CloudImage } from '@/lib/templates/cloudImages'
import { VENDORS } from '@/lib/templates/cloudImages'

import { visibilityBadge } from './CatalogVisibilityField'

export type FormatFilter = 'all' | 'cloud' | 'iso'

export type CatalogImage = CloudImage & {
  isCustom?: boolean
  isShared?: boolean
  ownedByCaller?: boolean
  sourceType?: string
  volumeId?: string | null
  grants?: { tenantIds?: string[]; vdcIds?: string[] } | null
}

/** A row of the custom images: the form of the image knows the rest. */
type StoredImage = Record<string, unknown> & { id: string; slug: string }

export interface ImageGroup {
  key: string
  /** Distribution name for a group, image name for a custom one. */
  title: string
  /** Newest first. */
  versions: CatalogImage[]
  isCustom: boolean
  /** An image its reader may edit and delete. */
  canMutate: boolean
  /** Who sees it (#903), of a custom image. */
  visibility: { label: string; color: 'default' | 'success' | 'info' } | null
}

/**
 * Newest first. Numeric segments compare as numbers, so 10 beats 9 and 24.10
 * beats 24.04; a version with no digits at all (Arch's "rolling") sorts last.
 */
function compareVersionsDesc(a: CloudImage, b: CloudImage): number {
  const parse = (v: string) => (String(v).match(/\d+/g) ?? []).map(Number)
  const av = parse(a.version)
  const bv = parse(b.version)
  if (!av.length || !bv.length) return av.length === bv.length ? 0 : av.length ? -1 : 1
  for (let i = 0; i < Math.max(av.length, bv.length); i++) {
    const diff = (bv[i] ?? 0) - (av[i] ?? 0)
    if (diff !== 0) return diff
  }

  return 0
}

/** Boot media, whose installation is done by hand. */
export const isIsoImage = (image: Pick<CloudImage, 'format'>) => String(image.format || '').toLowerCase() === 'iso'

/** The images of the catalogue: read, searched, grouped, brought up to date and deleted. */
export function useImageCatalog() {
  const t = useTranslations()
  const locale = useLocale()
  const rbac = useRBAC()
  const { showToast } = useToast()
  const { currentTenant, loading: tenantLoading } = useTenant()
  const isProviderTenant = !tenantLoading && currentTenant?.id === 'default'
  const [images, setImages] = useState<CatalogImage[]>([])
  const [vendors, setVendors] = useState(VENDORS as readonly { id: string; name: string; icon: string }[])
  const [loading, setLoading] = useState(true)
  const [formatFilter, setFormatFilter] = useState<FormatFilter>('all')
  const [search, setSearch] = useState('')
  // Where the built-in list comes from (remote JSON or the embedded copy)
  // and when it was last checked. Null until the first catalog response.
  const [meta, setMeta] = useState<CatalogMeta | null>(null)
  const [refreshing, setRefreshing] = useState(false)

  const fetchCatalog = () => {
    fetch('/api/v1/templates/catalog')
      .then(r => r.json())
      .then(res => {
        setImages(res.data?.images || [])
        if (res.data?.vendors) setVendors(res.data.vendors)
        setMeta(res.data?.meta ?? null)
        setLoading(false)
      })
      .catch(() => setLoading(false))
  }

  useEffect(() => { fetchCatalog() }, [])

  const filtered = useMemo(() => {
    let result = images
    if (formatFilter !== 'all') {
      result = result.filter(img => isIsoImage(img) === (formatFilter === 'iso'))
    }
    if (search.trim()) {
      const q = search.toLowerCase()
      result = result.filter(img =>
        img.name.toLowerCase().includes(q) ||
        img.vendor.toLowerCase().includes(q) ||
        img.tags.some(tag => tag.toLowerCase().includes(q))
      )
    }
    return result
  }, [images, formatFilter, search])

  // One entry per distribution rather than per image: an old release does not
  // compete for attention with the one people should take. Groups are built from
  // the FILTERED list, so searching "22.04" leaves Ubuntu with that version alone.
  const groups = useMemo(() => {
    const byVendor = new Map<string, ImageGroup>()
    const out: ImageGroup[] = []
    for (const image of filtered) {
      if (image.isCustom) {
        // One entry each: they carry their own edit and delete actions and have
        // no version lineage to collapse. The provider can mutate everything,
        // the shared entries it published itself included; a tenant only its own
        // private images, never those of the provider it sees in the catalogue.
        const own = image.ownedByCaller !== false
        out.push({
          key: `custom:${image.slug}`, title: image.name, versions: [image], isCustom: true,
          canMutate: isProviderTenant || (own && !image.isShared),
          visibility: isProviderTenant ? visibilityBadge(t, image) : own ? null : { label: t('templates.catalog.visibilityFromProvider'), color: 'info' },
        })
        continue
      }
      const existing = byVendor.get(image.vendor)
      if (existing) {
        existing.versions.push(image)
        continue
      }
      const group: ImageGroup = { key: `builtin:${image.vendor}`, title: '', versions: [image], isCustom: false, canMutate: false, visibility: null }
      byVendor.set(image.vendor, group)
      out.push(group)
    }
    for (const group of byVendor.values()) {
      group.versions.sort(compareVersionsDesc)
      const vendorId = group.versions[0].vendor
      group.title = vendors.find(v => v.id === vendorId)?.name ?? vendorId
    }

    return out
  }, [filtered, vendors, isProviderTenant, t])

  /** The stored image behind an entry of the catalogue, null when it is gone. */
  const customImage = async (image: CatalogImage) => {
    const res: { data?: StoredImage[] } = await fetch('/api/v1/templates/custom-images').then(r => r.json())

    return (res.data || []).find(ci => ci.slug === image.slug) ?? null
  }

  const remove = async (image: CatalogImage) => {
    try {
      const stored = await customImage(image)
      const res = stored && await fetch(`/api/v1/templates/custom-images/${stored.id}`, { method: 'DELETE' })
      if (res && !res.ok) showToast(t('templates.catalog.deleteFailed'), 'error')
    } catch {
      showToast(t('templates.catalog.deleteFailed'), 'error')
    }
    fetchCatalog()
  }

  // Provider admin only: the catalog is global, so a tenant never sees the
  // button, and a provider user needs admin.settings (the same gate the
  // route enforces server-side).
  const canRefresh = isProviderTenant && rbac.hasPermission('admin.settings')

  const refresh = async () => {
    setRefreshing(true)
    try {
      const res = await fetch('/api/v1/templates/catalog/refresh', { method: 'POST' })
      const json = await res.json().catch(() => ({}))
      const out = json?.data
      if (!res.ok || !out) {
        showToast(t('templates.catalog.refreshFailed', { error: json?.error || `HTTP ${res.status}` }), 'error')
      } else if (out.result === 'error') {
        showToast(t('templates.catalog.refreshFailed', { error: out.error || '' }), 'error')
      } else if (out.result === 'updated') {
        showToast(t('templates.catalog.refreshUpdated', {
          added: out.added?.length ?? 0,
          updated: out.updated?.length ?? 0,
          removed: out.removed?.length ?? 0,
        }), 'success')
      } else {
        showToast(t('templates.catalog.refreshUpToDate'), 'info')
      }
    } catch (e: unknown) {
      showToast(t('templates.catalog.refreshFailed', { error: e instanceof Error ? e.message : String(e) }), 'error')
    } finally {
      setRefreshing(false)
      fetchCatalog()
    }
  }

  // Provider setting: nodes that sit behind a proxy re-signing TLS cannot
  // verify the image servers. The switch is optimistic and rolls back when
  // the save fails.
  const setNodeTlsVerify = async (verify: boolean) => {
    const previous = meta
    setMeta(m => (m ? { ...m, nodeTlsVerify: verify } : m))
    try {
      const res = await fetch('/api/v1/templates/catalog/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nodeTlsVerify: verify }),
      })
      if (!res.ok) {
        const json = await res.json().catch(() => null)
        throw new Error(json?.error || `HTTP ${res.status}`)
      }
    } catch (e: unknown) {
      setMeta(previous)
      showToast(t('templates.catalog.nodeTlsVerifyFailed', { error: e instanceof Error ? e.message : String(e) }), 'error')
    }
  }

  const formatCheckedAt = (iso: string) => {
    const d = new Date(iso)
    return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(locale)
  }

  // "Catalog from <date>, checked <date>": the tooltip of the refresh
  // button, whose row has no room for it.
  const statusText = meta
    ? `${t('templates.catalog.catalogFrom', { date: meta.catalogUpdatedAt })}, ${meta.lastCheckedAt
      ? t('templates.catalog.lastChecked', { date: formatCheckedAt(meta.lastCheckedAt) })
      : t('templates.catalog.neverChecked')}`
    : ''

  return {
    loading, groups, vendors, meta, statusText, canRefresh, refreshing, refresh, setNodeTlsVerify, remove, customImage, reload: fetchCatalog,
    search, setSearch, formatFilter, setFormatFilter,
  }
}
