import { domainFailureKey } from './types'

type Translate = { (key: any, values?: Record<string, string>): string; has: (key: any) => boolean }

/** The names of the pools in the way, that a refusal keeps in its details. */
function poolsOf(details: unknown): string {
  try {
    const { pools } = (typeof details === 'string' ? JSON.parse(details) : details) ?? {}
    return Array.isArray(pools) ? pools.join(', ') : '-'
  } catch {
    return '-'
  }
}

/** What a VDI row of the audit log says of its error, in words when they exist, else as it is written. `t` is that of all the messages. */
export function vdiAuditText(t: Translate, row: { action: string; error_message: string; details?: unknown }): string {
  const { action, error_message: error } = row
  if (!action.startsWith('vdi.')) return error
  const keys = action.startsWith('vdi.domain.') ? [`vdi.${domainFailureKey(error)}`, `vdi.domains.errors.${error}`] : []
  const key = [...keys, `vdi.errors.${error}`].find(k => t.has(k))
  return key ? t(key, { pools: poolsOf(row.details) }) : error
}
