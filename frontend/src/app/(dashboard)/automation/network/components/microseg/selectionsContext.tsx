'use client'

import { createContext, useContext, useMemo, type ReactNode } from 'react'

import type { MicrosegSelection } from '@/lib/microseg/types'

const NONE: ReadonlyMap<string, MicrosegSelection> = new Map()

const SelectionsContext = createContext<ReadonlyMap<string, MicrosegSelection>>(NONE)

/** The groups of the policy a screen shows, by id: the flows with a group at one end name it from here. */
export function SelectionsProvider({ selections, children }: { selections: readonly MicrosegSelection[] | undefined; children: ReactNode }) {
  const value = useMemo(() => new Map((selections ?? []).map(s => [s.id, s] as const)), [selections])
  return <SelectionsContext.Provider value={value}>{children}</SelectionsContext.Provider>
}

/** The groups of the policy by id; empty outside a provider (a group is then named by its id). */
export const useSelectionsById = () => useContext(SelectionsContext)
