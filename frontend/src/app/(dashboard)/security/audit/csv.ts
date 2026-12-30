// CSV cell formatting for the audit export.
//
// The journal stores what the client sent: the actor column of a failed
// login is the raw email typed on the form, so a row can start with `=`,
// `+`, `-` or `@`. Opened in a spreadsheet, such a cell is evaluated as a
// formula (CSV injection, OWASP), and an embedded quote used to break the
// quoting of the whole line. Every cell is therefore quoted, quotes doubled,
// and a leading formula trigger neutralised with a quote prefix, which the
// spreadsheet shows as text.

import { spreadsheetText } from '@/lib/export/spreadsheet'

export function csvCell(value: unknown): string {
  return `"${spreadsheetText(value).replaceAll('"', '""')}"`
}

/** Rows (header first) to CSV text, one line per row, every cell quoted. */
export function toCsv(rows: readonly (readonly unknown[])[]): string {
  return rows.map(row => row.map(csvCell).join(',')).join('\n')
}
