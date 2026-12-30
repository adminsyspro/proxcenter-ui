// Settings of the orchestrator's Kubernetes sweep, with the bounds it enforces
// too: shared by the settings card (browser) and the settings route (server).

export interface MonitoringSettings {
  enabled: boolean
  intervalMinutes: number
  alertsEnabled: boolean
  minSeverity: 'warning' | 'critical'
  waitMinutes: number
  certWarnDays: number
  certCritDays: number
}

/** Bounds the orchestrator enforces too. */
export const MONITORING_BOUNDS = {
  intervalMinutes: [1, 15], waitMinutes: [2, 120], certCritDays: [1, 60], certWarnDays: [2, 180],
} as const

export function validMonitoringSettings(s: unknown): s is MonitoringSettings {
  const v = s as MonitoringSettings
  const int = (n: unknown, [lo, hi]: readonly [number, number]) => Number.isInteger(n) && (n as number) >= lo && (n as number) <= hi
  return !!v && typeof v.enabled === 'boolean' && typeof v.alertsEnabled === 'boolean'
    && (v.minSeverity === 'warning' || v.minSeverity === 'critical')
    && int(v.intervalMinutes, MONITORING_BOUNDS.intervalMinutes) && int(v.waitMinutes, MONITORING_BOUNDS.waitMinutes)
    && int(v.certCritDays, MONITORING_BOUNDS.certCritDays) && int(v.certWarnDays, MONITORING_BOUNDS.certWarnDays)
    && v.certWarnDays > v.certCritDays
}

