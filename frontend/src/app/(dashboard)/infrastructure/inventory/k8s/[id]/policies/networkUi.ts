// What the Network tab's parts share: the colours of the matrix cells and the
// pure steps from what the user typed to the request, from an error code to
// its wording.

import type { Theme } from '@mui/material'
import { alpha } from '@mui/material/styles'
import type { Cell, InboundState } from '@/lib/k8s/network/matrix'
import type { IsolationDrift } from '@/lib/k8s/network/isolation'
import type { PortSpec } from '@/lib/k8s/network/presets'

/** A matrix cell in the app's palette: orange is kept for the pointer and the selection. */
export function cellColor(theme: Theme, c: Cell): string {
  switch (c) {
    case 'allowed': return alpha(theme.palette.success.main, 0.45)
    case 'denied': return alpha(theme.palette.error.main, 0.45)
    case 'partial': return alpha(theme.palette.info.main, 0.4)
    case 'unknown': return theme.palette.action.selected
    default: return 'transparent'
  }
}

export const CELLS: Cell[] = ['allowed', 'partial', 'denied', 'unfiltered', 'unknown']

/** The sign a cell carries once large enough to read, besides its colour (none when nothing filters). */
export const CELL_ICON: Record<Cell, string | null> = {
  allowed: 'ri-check-line', partial: 'ri-subtract-line', denied: 'ri-close-line', unknown: 'ri-question-mark', unfiltered: null,
}

export const CELL_MIN = 22
/** A cell never grows past this, however few namespaces there are. */
export const CELL_MAX = { width: 96, height: 48 }
/** From this height a cell shows its sign. */
export const CELL_ICON_FROM = 26
const CELL_GAP = 2

const fit = (room: number, n: number, max: number) => Math.max(CELL_MIN, Math.min(max, Math.floor(room / n - CELL_GAP)))

/**
 * The size of a matrix cell that fills the room left once the row labels
 * (`labelWidth`) and the column labels (`headerHeight`) are drawn, for
 * `rows` x `cols` cells: as wide and as high as the room allows, between
 * CELL_MIN and CELL_MAX. A height of 0 (not known) keeps the smallest height.
 */
export function fitCellSize(room: { width: number; height: number; labelWidth: number; headerHeight: number }, rows: number, cols: number): { width: number; height: number } {
  if (room.width <= 0 || rows <= 0 || cols <= 0) return { width: CELL_MIN, height: CELL_MIN }
  return {
    width: fit(room.width - room.labelWidth, cols, CELL_MAX.width),
    height: room.height > 0 ? fit(room.height - room.headerHeight, rows, CELL_MAX.height) : CELL_MIN,
  }
}

export const stateColor = (s: InboundState): 'success' | 'info' | 'default' => {
  if (s === 'isolated') return 'success'
  return s === 'partial' ? 'info' : 'default'
}

export const driftColor = (d: IsolationDrift): 'success' | 'error' => (d === 'ok' ? 'success' : 'error')

/** "443, 8443/TCP, 53/UDP" as ports (TCP unless said); null when one cannot be read. */
export function parsePorts(text: string): PortSpec[] | null {
  const out: PortSpec[] = []
  for (const raw of text.split(/[\s,;]+/).filter(Boolean)) {
    const m = /^(\d{1,5})(?:\/(tcp|udp))?$/i.exec(raw)
    if (!m) return null
    const port = Number(m[1])
    if (port < 1 || port > 65535) return null
    out.push({ port, protocol: (m[2]?.toUpperCase() ?? 'TCP') as PortSpec['protocol'] })
  }
  return out
}

const WRITE_ERRORS = new Set(['invalid_cidr', 'invalid_ports', 'not_in_project', 'no_ingress_controller', 'foreign_policy', 'protected', 'forbidden', 'not_found', 'isolation_off'])
export const writeErrorKey = (code: unknown) => (typeof code === 'string' && WRITE_ERRORS.has(code) ? code : 'generic')

/** The percentage of protected applications as the table says it, or a dash without applications. */
export function appsText(apps: { total: number; protected: number } | null): string {
  if (!apps || apps.total === 0) return '-'
  return `${apps.protected}/${apps.total} · ${Math.round((100 * apps.protected) / apps.total)} %`
}
