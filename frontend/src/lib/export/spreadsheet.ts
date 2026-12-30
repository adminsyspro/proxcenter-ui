/**
 * A CSV cell a spreadsheet shows as text. Names come from guests, clusters and
 * login forms: a formula sign (= + - @, full width forms included) gets a quote
 * in front, which the spreadsheet reads as "this is text", at the start and
 * behind what may start another cell (semicolon, tab, line break), blanks and
 * double quotes skipped. Numbers are written as they are.
 */
export function spreadsheetText(value: unknown): string {
  if (value === null || value === undefined) return ''
  const text = String(value)

  if (typeof value === 'number') return text
  const lead = /^[\t\r\n]/.test(text) ? `'${text[0]}` : ''
  const rest = lead ? text.slice(1) : text

  // Behind a leading tab or line break, the quote in front covers the first sign.
  return lead + rest.replace(/(^|[;\t\r\n])([ \u00a0"]*)([=+\-@＝＋－＠])/g, (all, before, skipped, sign, at) =>
    lead && at === 0 && !before ? all : `${before}${skipped}'${sign}`)
}
