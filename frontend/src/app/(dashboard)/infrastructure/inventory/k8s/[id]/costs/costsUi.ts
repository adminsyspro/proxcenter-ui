import type { CostAggregate, CostRow } from '@/lib/k8s/costs/model'

export const COSTS_ICON = 'ri-funds-line'
export const PAGE_SIZES = [25, 50, 100]

/**
 * An amount in the app's language: two decimals, up to four below 0.01 so a
 * small cluster's cents do not all read 0.00; `$` only for OpenCost's default
 * prices, which are US dollars.
 */
export function formatAmount(v: number, dollars: boolean, locale?: string): string {
  const small = v !== 0 && Math.abs(v) < 0.01
  const n = v.toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: small ? 4 : 2 })
  return dollars ? '$' + n : n
}

/** A unit rate in the app's language, three significant digits: small rates keep their digits, long ones do not run on. */
export function formatRate(v: number | undefined, locale?: string): string {
  return v === undefined ? '?' : v.toLocaleString(locale, { maximumSignificantDigits: 3 })
}

/** A number as it goes into an input: the app's decimal mark, no grouping, no rounding of small rates. */
export function toInput(v: number, locale?: string): string {
  return v.toLocaleString(locale, { maximumFractionDigits: 8, useGrouping: false })
}

/** What a user typed as a number: comma or point, spaces ignored; null when empty or not a number. */
export function parseDecimal(raw: string): number | null {
  const s = raw.replace(/[\s\u00a0\u202f]/g, '').replace(',', '.')
  // Digits, one decimal point at most, an optional leading minus: checked without a backtracking pattern.
  const unsigned = s.startsWith('-') ? s.slice(1) : s
  if (unsigned === '' || unsigned === '.' || !/^[\d.]+$/.test(unsigned) || unsigned.indexOf('.') !== unsigned.lastIndexOf('.')) return null
  const n = Number(s)
  return Number.isFinite(n) ? n : null
}

/** An amount in a currency, two decimals, up to four below 0.01. */
export function formatMoney(v: number, currency: string, locale?: string): string {
  const small = v !== 0 && Math.abs(v) < 0.01
  return v.toLocaleString(locale, { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: small ? 4 : 2 })
}

/** Under a third of what is reserved actually used: worth a look. */
export function efficiencyColor(e: number): 'warning' | 'success' | 'default' {
  if (e < 0.33) return 'warning'
  if (e >= 0.66) return 'success'
  return 'default'
}

/** The icon of a row: the kind of a controller, a namespace or node icon, a neutral one for what belongs to nobody. */
export function rowIcon(row: CostRow, aggregate: CostAggregate): { kind?: string; remix: string } {
  if (row.special === 'idle') return { remix: 'ri-hourglass-line' }
  if (row.special) return { remix: 'ri-question-line' }
  if (aggregate === 'node') return { kind: 'node', remix: 'ri-server-line' }
  if (aggregate === 'namespace') return { kind: 'namespace', remix: 'ri-stack-line' }
  return { kind: row.kind?.toLowerCase(), remix: 'ri-box-3-line' }
}

/** Rows of the explorer's namespace (all when empty) whose name holds the search; idle capacity stays when no namespace is chosen. */
export function filterCostRows(rows: CostRow[], namespace: string, aggregate: CostAggregate, search: string): CostRow[] {
  const q = search.trim().toLowerCase()
  return rows.filter((r) => {
    if (namespace && aggregate !== 'node') {
      const ns = aggregate === 'namespace' ? r.name : r.namespace
      if (r.special || ns !== namespace) return false
    }
    return !q || r.name.toLowerCase().includes(q)
  })
}

const READ_ERRORS = new Set(['forbidden', 'not_found', 'auth_failed', 'unreachable', 'config'])

export function readErrorKey(code: string | null | undefined): string {
  return READ_ERRORS.has(code ?? '') ? (code as string) : 'unreachable'
}
