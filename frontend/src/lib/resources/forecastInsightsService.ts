import { aiTargetId, completeText, extractJsonObject, resolveAiTarget, type AiTarget } from '@/lib/ai/complete'
import { jsonLanguageInstruction } from '@/lib/ai/locale'
import { createReadingCache } from '@/lib/ai/readingCache'
import { safeLog } from '@/lib/log/sanitize'

import { infraScopeKey } from '@/lib/rbac/infraScope'

import { getResourcesOverview } from './overviewBuilder'
import type { ReadingRequest } from './readingRoute'
import {
  basicForecastReading,
  buildForecastPrompt,
  FORECAST_SYSTEM_PROMPT,
  sanitizeForecastReply,
  type ForecastInsights,
} from './forecastInsights'
import { forecastBase, forecastDigestOf } from './ruleReadings'

const MODEL_TIMEOUT_MS = 45_000
const MAX_TOKENS = 1500

const readings = createReadingCache<ForecastInsights>({ ttlMs: 15 * 60_000, fallbackTtlMs: 2 * 60_000, maxEntries: 200 })

type ForecastInsightsRequest = ReadingRequest

/** Null when the connection is not one of the tenant's. */
export async function getForecastInsights(request: ForecastInsightsRequest): Promise<ForecastInsights | null> {
  const target = await resolveAiTarget(request.tenantId)
  const key = `${request.tenantId}|${request.filterConnectionId ?? '*'}|${request.locale}|${infraScopeKey(request.rbacScope)}`

  return readings.get(key, aiTargetId(target), Boolean(request.refresh), () => computeForecastInsights(request, target))
}

async function computeForecastInsights(request: ForecastInsightsRequest, target: AiTarget | null): Promise<ForecastInsights | null> {
  const { data } = await getResourcesOverview(request)
  const scope = request.filterConnectionId
    ? data.connections?.find((c: { id: string }) => c.id === request.filterConnectionId)?.name
    : request.scopeAll
  if (!scope) return null

  const digest = forecastDigestOf(data, scope, request.dateLocale)
  const base = forecastBase(digest)

  if (target) {
    try {
      const reply = await completeText(target, {
        system: FORECAST_SYSTEM_PROMPT,
        user: buildForecastPrompt(digest, jsonLanguageInstruction(request.locale)),
        maxTokens: MAX_TOKENS,
        timeoutMs: MODEL_TIMEOUT_MS,
      })
      const reading = sanitizeForecastReply(extractJsonObject(reply), digest)

      if (reading) return { ...base, provider: target.provider, model: target.model, ...reading }
      console.warn('[resources/forecast-insights] unusable model reply, rule-based reading used')
    } catch (e: any) {
      console.warn('[resources/forecast-insights] model call failed:', safeLog(e?.message))
    }
  }

  return { ...base, provider: 'basic', aiFailed: target !== null, ...basicForecastReading(digest) }
}
