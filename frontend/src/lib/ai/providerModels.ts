/**
 * The OpenAI and Anthropic model IDs the settings start from, and what a
 * request to each provider must carry for them.
 *
 * One place on purpose (#1606): the defaults were spelled in four files and
 * the settings page, so a model the provider shut down kept being offered.
 * gpt-4.1-nano and o3-mini stopped answering on 23 Oct 2026, and the
 * Anthropic list carried two IDs that never existed. Check the providers'
 * deprecation pages before changing them:
 * https://developers.openai.com/api/docs/deprecations
 * https://platform.claude.com/docs/en/about-claude/model-deprecations
 */

/** OpenAI's cheapest current model with function calling. */
export const DEFAULT_OPENAI_MODEL = 'gpt-6-luna'

/** Anthropic's fastest current model. */
export const DEFAULT_ANTHROPIC_MODEL = 'claude-haiku-5-5'

/** Offered until the provider's own list loads: [model ID, label key under settings.openaiModels]. */
export const OPENAI_FALLBACK_MODELS: ReadonlyArray<readonly [string, string]> = [
  [DEFAULT_OPENAI_MODEL, 'gpt6Luna'],
  ['gpt-6.1-terra', 'gpt61Terra'],
  ['gpt-6.2-sol', 'gpt62Sol'],
]

/** Offered until the provider's own list loads: [model ID, label key under settings.anthropicModels]. */
export const ANTHROPIC_FALLBACK_MODELS: ReadonlyArray<readonly [string, string]> = [
  [DEFAULT_ANTHROPIC_MODEL, 'haiku'],
  ['claude-sonnet-5-5', 'sonnet'],
  ['claude-opus-5-5', 'opus'],
]

export const OPENAI_DEFAULT_BASE_URL = 'https://api.openai.com/v1'

/**
 * Whether requests to this OpenAI base URL go through the Responses API.
 *
 * OpenAI's own platform does, because Chat Completions no longer serves its
 * current models: measured on 20 Dec 2026, gpt-6-luna refuses `max_tokens`,
 * a temperature other than 1, and function tools unless reasoning is turned
 * off, which gpt-6.2-sol does not allow at all; older models refuse the
 * reasoning field instead. The Responses API took the same tool loop on
 * gpt-6-luna, gpt-6.1-terra, gpt-6.2-sol, gpt-5.6-luna, gpt-4.1-mini and
 * gpt-4o-mini. An OpenAI-compatible server behind a custom base URL (vLLM,
 * LiteLLM, Ollama's /v1) stays on the Chat Completions it implements.
 */
export function openAiUsesResponses(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname === 'api.openai.com'
  } catch {
    return false
  }
}

/**
 * The output cap of a request to a model that may reason first, never below
 * 4096: Anthropic's `max_tokens`, the Responses API's `max_output_tokens`.
 *
 * The reasoning counts toward the cap. Measured on 20 Dec 2026: with the
 * report analysis prompt at 1000 tokens, Claude Haiku 5.5 and Opus 5.5 cut the
 * answer short (229 characters for Haiku) and finished within about 1400 at
 * 4096; the AI reading on gpt-6-luna spent all of its 1500 tokens reasoning
 * and answered nothing. The cap only bounds what a reply may use.
 */
export const MIN_REASONING_OUTPUT_TOKENS = 4096

export function reasoningOutputCap(tokens: number): number {
  return Math.max(tokens, MIN_REASONING_OUTPUT_TOKENS)
}

/** The text of a Responses API reply: its message items' output_text parts, in order. */
export function responsesOutputText(json: any): string {
  const items = Array.isArray(json?.output) ? json.output : []

  return items
    .filter((item: any) => item?.type === 'message' && Array.isArray(item.content))
    .flatMap((item: any) => item.content)
    .filter((part: any) => part?.type === 'output_text' && typeof part.text === 'string')
    .map((part: any) => part.text)
    .join('')
}

/** The error message of a failed OpenAI call, from its body when it carries one. */
export async function openAiErrorMessage(response: Response): Promise<string> {
  const json = await response.json().catch(() => ({}))

  return json?.error?.message || `OpenAI error: ${response.status}`
}

/**
 * The options a model picker shows, so the saved model never renders blank.
 *
 * `missing` is true when the provider's own list loaded without the saved
 * model: it was retired or removed, and requests to it fail.
 */
export function pickerModels(
  models: readonly string[],
  saved: string | undefined,
  listedByProvider: boolean,
): { models: string[]; missing: boolean } {
  if (!saved || models.includes(saved)) return { models: [...models], missing: false }

  return { models: [...models, saved], missing: listedByProvider }
}
