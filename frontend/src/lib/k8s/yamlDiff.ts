// Side-by-side comparison of two resources' YAML. The fields Kubernetes
// writes for itself (identity, versions, status, change bookkeeping) are
// removed first, so only what a person configured is compared.

import { parse, stringify } from 'yaml'

const METADATA_NOISE = ['uid', 'resourceVersion', 'creationTimestamp', 'generation', 'managedFields', 'selfLink']
const ANNOTATION_NOISE = [
  'kubectl.kubernetes.io/last-applied-configuration',
  'deployment.kubernetes.io/revision',
]
/** Lines of the differing middle compared at most per side; past it the diff is cut and flagged. */
export const MAX_DIFF_LINES = 2000

/** Row type of a paired removed/added line: both sides present means a change. */
function pairType(left: string | undefined, right: string | undefined): DiffRowType {
  if (left !== undefined && right !== undefined) return 'changed'
  if (left !== undefined) return 'removed'

  return 'added'
}

export function normalizeForCompare(yamlText: string): string {
  let obj: any
  try {
    obj = parse(yamlText)
  } catch {
    return yamlText
  }
  if (!obj || typeof obj !== 'object') return yamlText
  delete obj.status
  const meta = obj.metadata
  if (meta && typeof meta === 'object') {
    for (const k of METADATA_NOISE) delete meta[k]
    if (meta.annotations && typeof meta.annotations === 'object') {
      for (const k of ANNOTATION_NOISE) delete meta.annotations[k]
      if (Object.keys(meta.annotations).length === 0) delete meta.annotations
    }
  }
  return stringify(obj, { lineWidth: 0 })
}

export type DiffRowType = 'same' | 'changed' | 'removed' | 'added'
export interface DiffRow { type: DiffRowType; left?: string; right?: string }

/** lcs[i][j] = length of the longest common subsequence of a[i..] and b[j..]. */
function lcsTable(a: string[], b: string[]): Uint16Array[] {
  const n = a.length
  const m = b.length
  const lcs: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1])
    }
  }
  return lcs
}

/** The edit script of two line lists; `common(i, j)` is the LCS length of a[i..] and b[j..]. */
function lcsWalk(a: string[], b: string[], common: (i: number, j: number) => number): DiffRow[] {
  const n = a.length
  const m = b.length
  const raw: DiffRow[] = []
  let i = 0
  let j = 0
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) { raw.push({ type: 'same', left: a[i], right: b[j] }); i++; j++ }
    else if (j < m && (i >= n || common(i, j + 1) >= common(i + 1, j))) { raw.push({ type: 'added', right: b[j] }); j++ }
    else { raw.push({ type: 'removed', left: a[i] }); i++ }
  }
  return raw
}

/** Pairs each run of removals with the run of additions next to it. */
function pairRuns(raw: DiffRow[]): DiffRow[] {
  const rows: DiffRow[] = []
  let k = 0
  while (k < raw.length) {
    if (raw[k].type === 'same') { rows.push(raw[k]); k++; continue }
    const removed: string[] = []
    const added: string[] = []
    while (k < raw.length && raw[k].type !== 'same') {
      if (raw[k].type === 'removed') removed.push(raw[k].left!)
      else added.push(raw[k].right!)
      k++
    }
    const len = Math.max(removed.length, added.length)
    for (let x = 0; x < len; x++) {
      const left = removed[x]
      const right = added[x]
      rows.push({ type: pairType(left, right), left, right })
    }
  }
  return rows
}

const sameRows = (lines: string[]): DiffRow[] => lines.map(l => ({ type: 'same', left: l, right: l }))

/**
 * Line diff by longest common subsequence, laid out for two columns: a
 * removal followed by an addition at the same place becomes one "changed"
 * row, so the two versions of a line face each other. The LCS table covers
 * only the middle the texts do not share at their start and end, capped at
 * MAX_DIFF_LINES per side; the walk still runs over the whole texts, so
 * that below the cap the rows are those of a full table (a shared end line
 * may face a middle line). Past the cap the rows stop there (truncated).
 */
export function diffLines(leftText: string, rightText: string): { rows: DiffRow[]; truncated: boolean; changes: number } {
  const a = leftText.replace(/\n$/, '').split('\n')
  const b = rightText.replace(/\n$/, '').split('\n')
  const n = a.length
  const m = b.length
  let start = 0
  while (start < n && start < m && a[start] === b[start]) start++
  let endA = n
  let endB = m
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB-- }

  if (endA - start > MAX_DIFF_LINES || endB - start > MAX_DIFF_LINES) {
    const midA = a.slice(start, start + MAX_DIFF_LINES)
    const midB = b.slice(start, start + MAX_DIFF_LINES)
    const table = lcsTable(midA, midB)
    const middle = pairRuns(lcsWalk(midA, midB, (i, j) => table[i][j]))
    return { rows: [...sameRows(a.slice(0, start)), ...middle], truncated: true, changes: middle.filter(r => r.type !== 'same').length }
  }

  // The full table's value from the middle's: past the middle, one side is a
  // tail of the shared end, a subsequence of the other side.
  const table = lcsTable(a.slice(start, endA), b.slice(start, endB))
  const shared = n - endA
  const common = (i: number, j: number) => (i <= endA && j <= endB ? table[i - start][j - start] + shared : Math.min(n - i, m - j))
  const rows = pairRuns(lcsWalk(a, b, common))
  return { rows, truncated: false, changes: rows.filter(r => r.type !== 'same').length }
}

export interface UnifiedLine { type: 'context' | 'removed' | 'added'; text: string; oldNo?: number; newNo?: number }
export interface UnifiedHunk {
  /** Unchanged lines folded before this hunk. */
  hiddenBefore: number
  lines: UnifiedLine[]
}

/**
 * The rows of diffLines laid out as GitHub shows a diff: one column, each
 * block's removed lines then its added ones, the line numbers before and
 * after, and only `context` unchanged lines around each change (the rest
 * folded, counted). Also counts the lines added and removed.
 */
export function unifiedHunks(rows: DiffRow[], context = 3): { hunks: UnifiedHunk[]; hiddenAfter: number; added: number; removed: number } {
  const lines: UnifiedLine[] = []
  let oldNo = 0
  let newNo = 0
  let k = 0
  while (k < rows.length) {
    if (rows[k].type === 'same') {
      lines.push({ type: 'context', text: rows[k].left ?? '', oldNo: ++oldNo, newNo: ++newNo })
      k++
      continue
    }
    const block: DiffRow[] = []
    while (k < rows.length && rows[k].type !== 'same') block.push(rows[k++])
    for (const r of block) if (r.left !== undefined) lines.push({ type: 'removed', text: r.left, oldNo: ++oldNo })
    for (const r of block) if (r.right !== undefined) lines.push({ type: 'added', text: r.right, newNo: ++newNo })
  }
  const keep = new Array<boolean>(lines.length).fill(false)
  lines.forEach((l, i) => {
    if (l.type === 'context') return
    for (let x = Math.max(0, i - context); x <= Math.min(lines.length - 1, i + context); x++) keep[x] = true
  })
  const hunks: UnifiedHunk[] = []
  let hidden = 0
  let current: UnifiedHunk | null = null
  lines.forEach((l, i) => {
    if (!keep[i]) {
      hidden++
      current = null
      return
    }
    if (!current) {
      current = { hiddenBefore: hidden, lines: [] }
      hunks.push(current)
      hidden = 0
    }
    current.lines.push(l)
  })
  return { hunks, hiddenAfter: hidden, added: lines.filter(l => l.type === 'added').length, removed: lines.filter(l => l.type === 'removed').length }
}
