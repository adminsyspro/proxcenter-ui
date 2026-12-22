import { beforeEach, vi } from 'vitest'

function matchesWidth(query: string, width: number): boolean {
  return [...query.matchAll(/(min|max)-width:\s*([\d.]+)px/g)].every(([, bound, px]) =>
    bound === 'min' ? width >= Number(px) : width <= Number(px))
}

/**
 * Runs the tests of the enclosing scope in a window `width` px wide, for what
 * reads `matchMedia` (`useMediaQuery`). jsdom's own window is fixed at 1024 px,
 * below MUI's `lg`, so a desktop layout has to ask for its width. Queries that
 * do not ask for a width still go to jsdom. The `@media` rules of the style
 * sheets stay at 1024 px: read those with `lgStyle`.
 */
export function withWindowWidth(width: number) {
  beforeEach(() => {
    const native = window.matchMedia.bind(window)
    const spy = vi.spyOn(window, 'matchMedia').mockImplementation(query => {
      if (!query.includes('-width:')) return native(query)
      const list = native(query)

      Object.defineProperty(list, 'matches', { value: matchesWidth(query, width) })
      return list
    })

    return () => spy.mockRestore()
  })
}
