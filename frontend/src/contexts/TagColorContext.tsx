'use client'

import React, { createContext, useContext, useEffect, useState, useCallback, useMemo, useRef } from 'react'

import { SettingsContext } from '@core/contexts/settingsContext'
import { INVENTORY_TAG_STYLES, type InventoryTagStyle } from '@configs/inventoryTagStyleConfig'

/* ------------------------------------------------------------------ */
/* PVE tag-style color-map parsing                                    */
/* ------------------------------------------------------------------ */

export type TagColorOverride = { bg: string; fg: string }
export type TagShape = 'circle' | 'dense' | 'full' | 'none'

/**
 * Parse PVE datacenter.cfg `tag-style` color-map string.
 * Format: "tag:RRGGBB[:RRGGBB];tag2:RRGGBB[:RRGGBB]"
 * First hex is background, optional second hex is font color.
 */
export function parseColorMap(colorMap: string): Record<string, TagColorOverride> {
  const result: Record<string, TagColorOverride> = {}
  if (!colorMap) return result

  colorMap.split(';').forEach(entry => {
    if (!entry) return
    const parts = entry.split(':')
    if (parts.length < 2) return
    const tag = parts[0]
    const bgHex = parts[1]
    const fgHex = parts[2]
    if (!tag || !bgHex || bgHex.length < 6) return

    result[tag] = {
      bg: `#${bgHex.slice(0, 6)}`,
      fg: fgHex && fgHex.length >= 6 ? `#${fgHex.slice(0, 6)}` : '#ffffff',
    }
  })

  return result
}

/**
 * Extract color-map from PVE tag-style property string.
 * tag-style is a key=value property string like:
 *   "color-map=prod:FF0000:FFFFFF;dev:00FF00,shape=full,ordering=config"
 * or the API may return it as a structured object.
 */
function extractColorMap(tagStyle: any): string {
  if (!tagStyle) return ''

  // If it's an object with color-map key (PVE API sometimes returns structured)
  if (typeof tagStyle === 'object' && tagStyle['color-map']) {
    return tagStyle['color-map']
  }

  // If it's a string, parse key=value pairs
  if (typeof tagStyle === 'string') {
    // PVE property format: "key=value,key=value" or "key=value key=value"
    const match = /color-map=([^,\s]+)/.exec(tagStyle)
    if (match) return match[1]
  }

  return ''
}

/**
 * Extract shape from PVE tag-style property.
 * Valid values: circle (default), dense, full, none.
 */
function extractShape(tagStyle: any): TagShape {
  if (!tagStyle) return 'full'

  if (typeof tagStyle === 'object' && tagStyle.shape) {
    const s = tagStyle.shape
    if (s === 'circle' || s === 'dense' || s === 'full' || s === 'none') return s
  }

  if (typeof tagStyle === 'string') {
    const match = /shape=(\w+)/.exec(tagStyle)
    if (match) {
      const s = match[1]
      if (s === 'circle' || s === 'dense' || s === 'full' || s === 'none') return s as TagShape
    }
  }

  return 'full'
}

/* ------------------------------------------------------------------ */
/* Per-account shape preference                                       */
/* ------------------------------------------------------------------ */

/**
 * The stored appearance setting as a shape the renderers understand, or null
 * when the datacenter keeps the last word. A cookie written by an older
 * release has no such key at all, and one written by a newer one may carry a
 * value this build does not know, so both fall back to the PVE shape.
 */
function readUserShape(stored: unknown): TagShape | null {
  if (typeof stored !== 'string') return null
  if (!(INVENTORY_TAG_STYLES as readonly string[]).includes(stored)) return null
  const style = stored as InventoryTagStyle

  return style === 'auto' ? null : style
}

/* ------------------------------------------------------------------ */
/* Context                                                            */
/* ------------------------------------------------------------------ */

type TagColorMap = Record<string, TagColorOverride>

/** Coming back to the page fires both focus and visibilitychange: one read is enough. */
const REFRESH_MIN_INTERVAL_MS = 5_000

type TagColorContextValue = {
  /** Get PVE color override for a tag on a specific connection */
  getOverride: (connId: string, tag: string) => TagColorOverride | undefined
  /** Get PVE tag shape for a specific connection */
  getShape: (connId: string) => TagShape
  /** Load color map for a connection (idempotent, fetches once) */
  loadConnection: (connId: string) => void
  /** Read the colours of a connection again, after a change of its datacenter options */
  refreshConnection: (connId: string) => void
  /** Check if a connection's colors have been loaded */
  isLoaded: (connId: string) => boolean
}

const TagColorContext = createContext<TagColorContextValue>({
  getOverride: () => undefined,
  getShape: () => 'full',
  loadConnection: () => {},
  refreshConnection: () => {},
  isLoaded: () => false,
})

export function TagColorProvider({ children }: { children: React.ReactNode }) {
  // Read straight from the context rather than through useSettings(), which
  // throws outside a SettingsProvider: this provider has to keep working in a
  // tree mounted without one, a unit test being the common case.
  const settingsContext = useContext(SettingsContext) as { settings?: { inventoryTagStyle?: unknown } } | null
  const userShape = readUserShape(settingsContext?.settings?.inventoryTagStyle)

  const [colorMaps, setColorMaps] = useState<Record<string, TagColorMap>>({})
  const [shapes, setShapes] = useState<Record<string, TagShape>>({})
  const loadedRef = useRef<Set<string>>(new Set())
  // Last request of each connection: throttles the refreshes and lets a late
  // answer be told from the current one.
  const requestsRef = useRef<Map<string, { at: number; pending: boolean }>>(new Map())

  const refreshConnection = useCallback((connId: string) => {
    if (!connId) return
    const request = { at: Date.now(), pending: true }

    requestsRef.current.set(connId, request)
    const isCurrent = () => requestsRef.current.get(connId) === request

    fetch(`/api/v1/connections/${encodeURIComponent(connId)}/cluster/options`, { cache: 'no-store' })
      .then(res => res.ok ? res.json() : null)
      .then(json => {
        const data = json?.data
        if (!data || !isCurrent()) return

        const tagStyle = data['tag-style']
        const parsed = parseColorMap(extractColorMap(tagStyle))
        const shape = extractShape(tagStyle)

        loadedRef.current.add(connId)
        // An unchanged answer keeps the state, so it re-renders nothing.
        setShapes(prev => prev[connId] === shape ? prev : { ...prev, [connId]: shape })
        setColorMaps(prev => JSON.stringify(prev[connId] ?? {}) === JSON.stringify(parsed) ? prev : { ...prev, [connId]: parsed })
      })
      .catch(() => {
        // Silently fail - fallback colors will be used
        loadedRef.current.add(connId)
      })
      .finally(() => {
        request.pending = false
      })
  }, [])

  const loadConnection = useCallback((connId: string) => {
    if (loadedRef.current.has(connId) || requestsRef.current.get(connId)?.pending) return
    refreshConnection(connId)
  }, [refreshConnection])

  // The colours may have been changed in Proxmox while the user was away from
  // the page: one read per connection on the way back (#1630).
  useEffect(() => {
    const refreshStale = () => {
      if (document.visibilityState === 'hidden') return
      for (const connId of loadedRef.current) {
        const last = requestsRef.current.get(connId)
        if (!last?.pending && Date.now() - (last?.at ?? 0) >= REFRESH_MIN_INTERVAL_MS) refreshConnection(connId)
      }
    }

    window.addEventListener('focus', refreshStale)
    document.addEventListener('visibilitychange', refreshStale)

    return () => {
      window.removeEventListener('focus', refreshStale)
      document.removeEventListener('visibilitychange', refreshStale)
    }
  }, [refreshConnection])

  const getOverride = useCallback((connId: string, tag: string): TagColorOverride | undefined => {
    return colorMaps[connId]?.[tag]
  }, [colorMaps])

  const getShape = useCallback((connId: string): TagShape => {
    // The account's own choice outranks the datacenter. Left on `auto`, which
    // is the shipped default, the PVE `tag-style` shape stays in charge.
    if (userShape) return userShape

    return shapes[connId] || 'full'
  }, [shapes, userShape])

  const isLoaded = useCallback((connId: string) => loadedRef.current.has(connId), [])

  const value = useMemo(
    () => ({ getOverride, getShape, loadConnection, refreshConnection, isLoaded }),
    [getOverride, getShape, loadConnection, refreshConnection, isLoaded],
  )

  return (
    <TagColorContext.Provider value={value}>
      {children}
    </TagColorContext.Provider>
  )
}

/**
 * Hook to get tag color with PVE override support.
 * Returns a getColor function that checks PVE overrides first, then falls back to hash-based palette.
 */
export function useTagColors(connId?: string) {
  const ctx = useContext(TagColorContext)

  // Trigger load for this connection
  React.useEffect(() => {
    if (connId) ctx.loadConnection(connId)
  }, [connId, ctx])

  const getColor = useCallback((tag: string, overrideConnId?: string): { bg: string; fg: string } => {
    const id = overrideConnId || connId
    if (id) {
      const override = ctx.getOverride(id, tag)
      if (override) return override
    }
    // Fallback to hash-based palette
    return { bg: tagColorFallback(tag), fg: '#ffffff' }
  }, [connId, ctx])

  return { getColor, getOverride: ctx.getOverride, getShape: ctx.getShape, loadConnection: ctx.loadConnection, refreshConnection: ctx.refreshConnection }
}

/* ------------------------------------------------------------------ */
/* Fallback hash-based palette (same as existing tagColor)            */
/* ------------------------------------------------------------------ */

const TAG_PALETTE = [
  '#e57000', '#2e7d32', '#1565c0', '#6a1b9a', '#00838f',
  '#c62828', '#ad1457', '#4e342e', '#455a64', '#7a7a00',
]

function hashStringToInt(str: string) {
  let h = 0
  for (let i = 0; i < str.length; i++) h = Math.trunc(h * 31 + str.codePointAt(i)!)
  return Math.abs(h)
}

export function tagColorFallback(tag: string): string {
  const idx = hashStringToInt(tag.toLowerCase()) % TAG_PALETTE.length
  return TAG_PALETTE[idx]
}
