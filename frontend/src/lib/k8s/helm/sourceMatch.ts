import type { ChartSource } from './sourceRepo'

/**
 * The recorded source of a release when it is the chart its newest revision
 * runs (`chartName`, '' when the revision names none), null otherwise: a
 * record left by a refused install, or by a release reinstalled outside
 * ProxCenter under the same name, no longer says where the release comes from.
 */
export function sourceOfChart(recorded: ChartSource | null, chartName: string): ChartSource | null {
  return recorded && recorded.chart === chartName ? recorded : null
}
