// The currencies a price can be set in (ISO 4217): the list the green
// settings already offer, so a code no spreadsheet or FinOps tool knows is
// never stored.
export const CURRENCY_CODES = [
  'EUR', 'USD', 'GBP', 'CHF', 'CAD', 'AUD', 'JPY', 'CNY', 'SEK', 'NOK', 'DKK',
  'PLN', 'CZK', 'HUF', 'RON', 'BRL', 'INR', 'KRW', 'TRY', 'ZAR', 'MXN',
] as const

export type CurrencyCode = (typeof CURRENCY_CODES)[number]

export function isCurrencyCode(value: string): value is CurrencyCode {
  return (CURRENCY_CODES as readonly string[]).includes(value)
}

/** "CAD - dollar canadien" in the reader's language, the code alone if the runtime has no name for it. */
export function currencyLabel(code: string, locale: string): string {
  try {
    const name = new Intl.DisplayNames([locale], { type: 'currency' }).of(code)
    return name && name !== code ? `${code} - ${name}` : code
  } catch {
    return code
  }
}
