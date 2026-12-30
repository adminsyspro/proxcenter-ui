// Small helpers shared by the etcd views.

/** The words of a schedule ProxCenter offers; any other cron as is. */
export function scheduleLabel(t: (k: string, v?: Record<string, string | number>) => string, cron: string): string {
  const known: Record<string, string> = { '0 */6 * * *': 'every6h', '0 */12 * * *': 'every12h', '0 0 * * *': 'daily' }
  return known[cron] ? t(`schedule.${known[cron]}`) : t('schedule.custom', { cron })
}

const KNOWN_ERRORS = new Set(['etcd_unsupported', 'run_not_changeable', 'connection_busy', 'unavailable', 'invalid_etcd', 'invalid_request', 'no_target'])

/** The message key of an error code the etcd routes answer; "generic" for any other. */
export const errorKey = (code: unknown) => (typeof code === 'string' && KNOWN_ERRORS.has(code) ? code : 'generic')
