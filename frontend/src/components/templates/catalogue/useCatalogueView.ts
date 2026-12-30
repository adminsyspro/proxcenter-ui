'use client'

import { useSyncExternalStore } from 'react'

/** The views of each catalogue, the one it opens on first. */
const VIEWS = { images: ['cards', 'list', 'table'], vdi: ['list', 'table'] } as const

export type CatalogueName = keyof typeof VIEWS
export type CatalogueView = (typeof VIEWS)[CatalogueName][number]

export const viewStorageKey = (name: CatalogueName) => `templates-view-${name}`

/** The last choices, where the browser refuses to keep them (private window, storage blocked). */
const unkept = new Map<CatalogueName, CatalogueView>()
const listeners = new Set<() => void>()

function read(name: CatalogueName): CatalogueView {
  const views: readonly CatalogueView[] = VIEWS[name]
  const last = unkept.get(name)
  if (last) return last
  try {
    const kept = window.localStorage.getItem(viewStorageKey(name))

    return views.find(v => v === kept) ?? views[0]
  } catch {
    return views[0]
  }
}

function choose(name: CatalogueName, view: CatalogueView) {
  try {
    window.localStorage.setItem(viewStorageKey(name), view)
    unkept.delete(name)
  } catch {
    unkept.set(name, view)
  }
  for (const changed of listeners) changed()
}

function subscribe(changed: () => void) {
  listeners.add(changed)

  return () => { listeners.delete(changed) }
}

/** How a catalogue of the templates is shown, kept by this browser. */
export function useCatalogueView(name: CatalogueName) {
  const views: readonly CatalogueView[] = VIEWS[name]

  return { view: useSyncExternalStore(subscribe, () => read(name), () => views[0]), views, choose: (view: CatalogueView) => choose(name, view) }
}
