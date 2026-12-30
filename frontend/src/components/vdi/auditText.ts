import { domainFailureKey } from './types'

type Translate = { (key: string, values?: Record<string, string>): string; has: (key: string) => boolean }

/** What the dialogs say of their own refusals, where the text of the pools would be wrong. */
const OWN_TEXT: Record<string, string> = {
  'vdi.realm.name_taken': 'realms.nameTaken',
  'vdi.portal.name_taken': 'portals.nameTaken',
  'vdi.template.name_taken': 'templates.refusals.name_taken',
  'vdi.template.clone_refused': 'templates.refusals.clone_refused',
}
/** The texts of `vdi.errors` that speak of a pool. */
const OF_POOLS = ['name_taken', 'clone_refused']

/** Details may be kept as text, cut short or not. */
function read(details: unknown): { pools?: unknown; steps?: unknown; server?: unknown } {
  try {
    return (typeof details === 'string' ? JSON.parse(details) : details) ?? {}
  } catch {
    return {}
  }
}

/** The error of an audit row in the user's language; that of another part of ProxCenter, or an unknown one, as it is written. */
export function vdiAuditText(t: Translate, row: { action: string; error_message: string; details?: unknown }): string {
  const { action, error_message: error } = row
  if (!action.startsWith('vdi.')) return error
  const area = action.split('.', 2).join('.')
  const { pools, steps, server } = read(row.details)
  const failed = Array.isArray(steps) ? steps.find(s => s?.ok === false)?.step : undefined
  const keys = area === 'vdi.domain' ? [domainFailureKey(error, failed), `domains.errors.${error}`] : [OWN_TEXT[`${area}.${error}`]]
  if (area === 'vdi.pool' || area === 'vdi.desktop' || !OF_POOLS.includes(error)) keys.push(`errors.${error}`)
  if (area === 'vdi.app') keys.unshift(`apps.errors.${error}`)
  // Of an application server: its own text, where the shared one speaks of a desktop.
  if (server === true) keys.unshift(`servers.errors.${error}`)
  const key = keys.find(k => k && t.has(`vdi.${k}`))
  return key ? t(`vdi.${key}`, { pools: Array.isArray(pools) ? pools.join(', ') : '-' }) : error
}

/** What a VDI row of the audit log says was done; an unknown action, as it is written. */
export function vdiActionText(t: Translate, action: string): string {
  const [, area, ...rest] = action.split('.')
  const name = [area, ...rest].join('_')
  const key = [`audit.actions.${name}`, area === 'domain' && `domains.events.${rest.join('_')}`, `sessions.detail.events.${name}`].find(k => k && t.has(`vdi.${k}`))
  return key ? t(`vdi.${key}`) : action
}
