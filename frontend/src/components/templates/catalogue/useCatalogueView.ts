'use client'

import { useSyncExternalStore } from 'react'

export type CatalogueView = 'list' | 'table'

export const VIEW_STORAGE_KEY = 'templates-view'

/** The last choice, where the browser refuses to keep it (private window, storage blocked). */
let unkept: CatalogueView | null = null
const listeners = new Set<() => void>()

function read(): CatalogueView {
  if (unkept) return unkept
  try {
    return window.localStorage.getItem(VIEW_STORAGE_KEY) === 'table' ? 'table' : 'list'
  } catch {
    return 'list'
  }
}

function choose(view: CatalogueView) {
  try {
    window.localStorage.setItem(VIEW_STORAGE_KEY, view)
    unkept = null
  } catch {
    unkept = view
  }
  for (const changed of listeners) changed()
}

function subscribe(changed: () => void) {
  listeners.add(changed)

  return () => { listeners.delete(changed) }
}

/** How the catalogues of the templates are shown, the same for all of them and kept by this browser. */
export function useCatalogueView() {
  return { view: useSyncExternalStore(subscribe, read, (): CatalogueView => 'list'), choose }
}
