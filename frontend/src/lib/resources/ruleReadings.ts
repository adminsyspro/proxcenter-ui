// The inputs of the resources page's two readings (capacity forecast,
// optimisation plan), taken from an overview snapshot, and their rule-based
// versions. Pure: the services add the model call and the cache, the demo
// serves the rule-based readings of its own overview.

import { calculateImprovedPredictions } from '@/app/(dashboard)/infrastructure/resources/algorithms/improvedPrediction'
import { calculateHealthScoreWithDetails } from '@/app/(dashboard)/infrastructure/resources/algorithms/healthScore'
import { computeClusterRunway } from '@/app/(dashboard)/infrastructure/resources/algorithms/capacityPlanning'
import { DEFAULT_HISTORY_WINDOW_DAYS } from '@/app/(dashboard)/infrastructure/resources/algorithms/historyWindow'

import { basicForecastReading, buildForecastDigest, dataConfidence, type ForecastDigest, type ForecastInsights } from './forecastInsights'
import { basicPlan, buildPlanLevers, type OptimizationPlan, type PlanLever } from './optimizationPlan'

/** What the overview route answers under `data`, as the readings use it. */
export type OverviewData = Record<string, any>

/** The forecast digest of a scope's overview. */
export function forecastDigestOf(data: OverviewData, scope: string, dateLocale?: string): ForecastDigest {
  const windowDays = DEFAULT_HISTORY_WINDOW_DAYS
  const trends = data.trends ?? []
  const { alerts } = calculateImprovedPredictions(data.kpis, trends.slice(-windowDays), data.thresholds, undefined, dateLocale)
  const healthScore = calculateHealthScoreWithDetails(data.kpis, alerts, data.thresholds).score
  const clusters = (data.clusters ?? []).map((cluster: any) => ({
    ...cluster,
    alerts: computeClusterRunway(cluster, data.thresholds, windowDays).alerts,
  }))

  return buildForecastDigest({
    scope,
    thresholds: data.thresholds,
    windowDays,
    trends,
    kpis: data.kpis,
    alerts,
    healthScore,
    healthHistory: data.healthScoreHistory ?? [],
    clusters,
    pools: data.storagePools ?? [],
    stopped: data.stoppedAllocation ?? null,
  })
}

/** The levers of the optimisation plan of an overview. */
export function planLeversOf(data: OverviewData): PlanLever[] {
  return buildPlanLevers({
    overprovisioning: data.overprovisioning ?? null,
    stopped: data.stoppedAllocation ?? null,
    largestStopped: data.largestStopped ?? [],
    clusters: data.clusters ?? [],
    nodes: data.nodes ?? [],
    thresholds: data.thresholds,
  })
}

/** The fields every forecast reading carries, whoever wrote it. */
export function forecastBase(digest: ForecastDigest): Pick<ForecastInsights, 'generatedAt' | 'dataConfidence' | 'historyDays'> {
  return { generatedAt: new Date().toISOString(), dataConfidence: dataConfidence(digest.historyDays), historyDays: digest.historyDays }
}

/** The rule-based forecast reading of an overview. */
export function ruleForecastReading(data: OverviewData, scope: string): ForecastInsights {
  const digest = forecastDigestOf(data, scope)

  return { ...forecastBase(digest), provider: 'basic', ...basicForecastReading(digest) }
}

/** The rule-based optimisation plan of an overview. */
export function rulePlan(data: OverviewData): OptimizationPlan {
  return { provider: 'basic', generatedAt: new Date().toISOString(), ...basicPlan(planLeversOf(data)) }
}
