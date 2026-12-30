/** The values of a multiple select: its list, or the comma list autofill hands back. */
export function multiSelectValue(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string')
  return typeof value === 'string' ? value.split(',').filter(Boolean) : []
}
