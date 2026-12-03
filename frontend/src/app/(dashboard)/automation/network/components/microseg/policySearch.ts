import { useEffect } from 'react'

/** The text a search of the Policy sub-tab looks for: trimmed, in lower case; empty means no search. */
export function searchNeedle(text: string | undefined): string {
  return (text ?? '').trim().toLowerCase()
}

/** Whether one of the texts holds the needle, whatever the case; everything matches an empty needle. */
export function matchesSearch(needle: string, texts: readonly (string | number | null | undefined)[]): boolean {
  if (!needle) return true
  return texts.some(text => text !== null && text !== undefined && String(text).toLowerCase().includes(needle))
}

/** The names and VMIDs of the guests each key gathers (a group by its id, a rule by the id it places them with). */
export function guestTextsBy<G extends { name: string; vmid: number }>(guests: Iterable<G>, keysOf: (guest: G) => readonly string[]): Map<string, (string | number)[]> {
  const out = new Map<string, (string | number)[]>()
  for (const g of guests) {
    for (const key of keysOf(g)) {
      const texts = out.get(key) ?? []
      texts.push(g.name, g.vmid)
      out.set(key, texts)
    }
  }
  return out
}

/** Tells the owner how many items of a section match the search (null without a search), whenever it changes. */
export function useMatchCount(needle: string, count: number, onMatchCount?: (count: number | null) => void) {
  const shown = needle ? count : null
  useEffect(() => {
    onMatchCount?.(shown)
  }, [shown, onMatchCount])
}
