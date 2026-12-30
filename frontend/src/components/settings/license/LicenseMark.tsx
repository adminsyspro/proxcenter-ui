'use client'

import { useTheme } from '@mui/material/styles'

import { Features } from '@/lib/license/features'

import type { LicenseSectionRow } from './LicensesSection'

/** The icon the menus already give to what each add-on opens; the logos are those of the products. */
const OPTION_MARKS: Record<string, string> = {
  [Features.KUBERNETES]: 'kubernetes',
  [Features.HA]: 'ri-shield-check-line',
  [Features.API_ACCESS]: 'ri-code-box-line',
  [Features.VDI]: 'ri-computer-line',
}

/**
 * What stands for a license: the logo of the nodes it counts, or the icon of
 * its add-on. A key of several add-ons, or of one this version does not know,
 * keeps the puzzle.
 */
export function licenseMark(row: Pick<LicenseSectionRow, 'role' | 'capabilities'>): string {
  if (row.role !== 'option') return 'proxmox'
  const marks = new Set((row.capabilities ?? []).map(id => OPTION_MARKS[id] ?? 'ri-puzzle-line'))
  return marks.size === 1 ? [...marks][0] : 'ri-puzzle-line'
}

/** `mark`: `proxmox`, `kubernetes`, or the class of an icon. Decorative: the name is always next to it. */
export default function LicenseMark({ mark, size }: { mark: string; size: number }) {
  const dark = useTheme().palette.mode === 'dark'
  if (mark === 'kubernetes') return <img src='/images/kubernetes-logo.svg' alt='' width={size} height={size} />
  if (mark === 'proxmox') return <img src={dark ? '/images/proxmox-logo-dark.svg' : '/images/proxmox-logo.svg'} alt='' width={size} height={size} />
  return <i className={mark} aria-hidden='true' style={{ fontSize: size }} />
}
