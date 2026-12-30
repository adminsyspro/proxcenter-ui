/**
 * The order Array.prototype.sort() uses without a comparator (UTF-16 code
 * units), spelled out so every sort names its order. Byte-exact where a
 * protocol needs it (the canonical query of an AWS signature), stable
 * across locales everywhere else.
 */
export const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : Number(a > b))
