export const dynamic = "force-dynamic"
import { NextResponse } from 'next/server'

import { getCurrentTenantId } from "@/lib/tenant"
import { languageInstruction, normalizeTimeZone } from '@/lib/ai/locale'
import { validateAIUrl } from '@/lib/ai/url-guard'
import { ollamaCanThink, ollamaOptions, ollamaThread } from '@/lib/ai/ollama'
import { collectActionCards } from '@/lib/ai/actions/cards'
import { resolveAssistantTools } from '@/lib/ai/actions/resolve'
import { collectCharts } from '@/lib/ai/charts'
import { collectTargetChoices, consultedOk } from '@/lib/ai/choices'
import { buildAiSystemPrompt } from '@/lib/ai/context'
import { buildToolContext } from '@/lib/tools/catalog'
import { cephAllowedForCaller } from '@/lib/ceph/tenantGuard'
import { toolsForProvider, type AiProvider, type ToolWire } from '@/lib/ai/tools/adapters'
import { runToolRounds, userTextOf, type SendTurn, type ToolMode } from '@/lib/ai/tools/loop'
import { openChatRequest } from '@/lib/ai/chatRequest'
import { OPENAI_DEFAULT_BASE_URL, openAiErrorMessage, openAiUsesResponses, reasoningOutputCap } from '@/lib/ai/providerModels'

function stripTrailingSlashes(value: string): string {
  let end = value.length
  while (end > 0 && value[end - 1] === '/') end--
  return value.slice(0, end)
}

// POST /api/v1/ai/chat - Envoyer un message au LLM
export async function POST(request: Request) {
  try {
    // The IaaS gate, connection.view and the Enterprise feature, then the
    // request, its locale and the tenant's AI settings (lib/ai/chatRequest).
    const opened = await openChatRequest(request)
    if (opened.ok === false) return opened.response
    const { messages, timeZone, conversationId, uiLocale, lang, settings } = opened.chat

    if (!settings.enabled) {
      return NextResponse.json({
        error: lang === 'fr'
          ? 'L\'assistant IA n\'est pas activé. Allez dans Paramètres → Intelligence Artificielle pour le configurer.'
          : 'The AI assistant is not enabled. Go to Settings → Artificial Intelligence to configure it.'
      }, { status: 400 })
    }

    const provider = settings.provider as AiProvider

    if (provider !== 'ollama' && provider !== 'openai' && provider !== 'anthropic') {
      throw new Error(`Unknown provider: ${settings.provider}`)
    }

    const tenantId = await getCurrentTenantId()

    // The snapshot is RBAC-scoped and is reused as the tool context, so the
    // tools can only ever reach what the prompt was already allowed to show.
    // Read-only unless every condition for proposing actions holds, see the helper.
    const assistant = await resolveAssistantTools({ tenantId, conversationId, messages })

    const { prompt: systemPrompt, snapshot } = await buildAiSystemPrompt(lang, uiLocale, {
      toolsEnabled: true,
      ...(assistant.actionsEnabled ? { actionsEnabled: true } : {}),
    })
    const toolCtx = {
      ...buildToolContext(snapshot, tenantId, uiLocale, normalizeTimeZone(timeZone)),
      // Ceph verdict taken here, in the request scope, on the raw principal.
      cephVisible: await cephAllowedForCaller(),
      ...(assistant.actions ? { actions: assistant.actions } : {}),
    }
    // The SSRF guard's own contract requires every AI route that fetches an
    // operator-supplied base URL to go through it.
    const openaiBase = provider === 'openai'
      ? stripTrailingSlashes(settings.openaiBaseUrl ? await validateAIUrl(settings.openaiBaseUrl) : OPENAI_DEFAULT_BASE_URL)
      : ''
    const wire: ToolWire = provider === 'openai' && openAiUsesResponses(openaiBase) ? 'openai-responses' : provider
    const wireTools = toolsForProvider(wire, assistant.tools)

    let send: SendTurn
    let initialMessages: any[]
    let model: string

    /**
     * The tool fields for one turn, per mode.
     *
     * `none` keeps the declaration and forbids new calls, because a thread that
     * already holds tool blocks is rejected by Anthropic (and by several
     * OpenAI-compatible gateways) when the `tools` field disappears. Only `off`
     * omits it, and the loop restricts that to a thread with no tool turn yet.
     */
    const toolFields = (mode: ToolMode) => {
      if (mode === 'off') return {}
      if (mode === 'auto') return { tools: wireTools }

      if (provider === 'anthropic') return { tools: wireTools, tool_choice: { type: 'none' } }
      if (provider === 'openai') return { tools: wireTools, tool_choice: 'none' }

      // Ollama has no tool_choice, and does not validate tool blocks against a
      // declaration, so withholding the field is enough to close the loop.
      return {}
    }

    if (provider === 'ollama') {
      // The SSRF guard's own contract requires every AI route that fetches an
      // operator-supplied base URL to go through it. The chat routes used to
      // skip it while `ai/test` and `ai/models` honoured it.
      const ollamaBase = await validateAIUrl(settings.ollamaUrl)

      model = settings.ollamaModel
      initialMessages = ollamaThread(systemPrompt, messages, languageInstruction(uiLocale))

      send = async (msgs, mode, opts) => {
        // The replay of an empty turn runs without thinking (see `ollamaCanThink`).
        const noThink = opts?.retryEmpty === true && await ollamaCanThink(ollamaBase, settings.ollamaModel)
        const response = await fetch(`${ollamaBase}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model: settings.ollamaModel,
            messages: msgs,
            stream: false,
            ...toolFields(mode),
            ...(noThink ? { think: false } : {}),
            options: ollamaOptions(),
          })
        })

        if (!response.ok) {
          const text = await response.text()

          throw new Error(`Ollama error: ${text}`)
        }

        return response.json()
      }
    } else if (wire === 'openai-responses') {
      // OpenAI's own platform: the Responses API, the only one that still
      // serves its current models with tools (lib/ai/providerModels). Nothing
      // is kept on OpenAI's side (store: false): every turn sends the whole
      // thread, the reasoning items the model returned included.
      model = settings.openaiModel
      initialMessages = messages.map((m: any) => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: m.content,
      }))

      send = async (msgs, mode) => {
        const response = await fetch(`${openaiBase}/responses`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${settings.openaiKey}`
          },
          body: JSON.stringify({
            model: settings.openaiModel,
            instructions: systemPrompt,
            input: msgs,
            store: false,
            max_output_tokens: reasoningOutputCap(1000),
            ...toolFields(mode),
          })
        })

        if (!response.ok) throw new Error(await openAiErrorMessage(response))

        return response.json()
      }
    } else if (provider === 'openai') {
      // An OpenAI-compatible server (vLLM, LiteLLM, Ollama's /v1) behind a
      // custom base URL keeps the Chat Completions it implements.
      model = settings.openaiModel
      initialMessages = [
        { role: 'system', content: systemPrompt },
        ...messages,
      ]

      send = async (msgs, mode) => {
        const response = await fetch(`${openaiBase}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${settings.openaiKey}`
          },
          body: JSON.stringify({
            model: settings.openaiModel,
            messages: msgs,
            max_tokens: 1000,
            ...toolFields(mode),
          })
        })

        if (!response.ok) throw new Error(await openAiErrorMessage(response))

        return response.json()
      }
    } else {
      model = settings.anthropicModel
      // Only the incoming history is flattened to text. The loop appends its
      // own turns verbatim, because a tool_use block must be echoed back
      // unchanged for the matching tool_result to be accepted.
      initialMessages = messages.map((m: any) => ({
        role: m.role === 'assistant' ? 'assistant' : 'user',
        content: m.content
      }))

      send = async (msgs, mode) => {
        const response = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': settings.anthropicKey,
            'anthropic-version': '2023-06-01'
          },
          body: JSON.stringify({
            model: settings.anthropicModel,
            system: systemPrompt,
            messages: msgs,
            max_tokens: reasoningOutputCap(1000),
            ...toolFields(mode),
          })
        })

        if (!response.ok) {
          const json = await response.json().catch(() => ({}))

          throw new Error(json?.error?.message || `Anthropic error: ${response.status}`)
        }

        return response.json()
      }
    }

    const outcome = await runToolRounds({
      provider: wire,
      tools: assistant.tools,
      ctx: toolCtx,
      userText: userTextOf(messages),
      messages: initialMessages,
      send,
    })

    const actionCards = collectActionCards(outcome.trace)
    const choices = collectTargetChoices(outcome.trace)

    return NextResponse.json({
      response: outcome.text,
      provider,
      model,
      // What the assistant consulted, so the drawer can show it and an
      // operator can tell a tool failure from a model that stayed vague.
      toolCalls: outcome.trace.map(t => ({
        name: t.name,
        ok: consultedOk(t),
        error: t.error,
        durationMs: t.durationMs,
        truncated: t.truncated,
      })),
      // Drawn by the widget from the tool results, never written by the model.
      charts: collectCharts(outcome.trace),
      // Signed cards the user approves in the widget; present only when the assistant proposed some.
      ...(actionCards.cards.length || actionCards.plans.length ? { actions: actionCards } : {}),
      // Targets an ambiguous reference matched, computed by the resolvers: the user clicks one.
      ...(choices.length ? { choices } : {}),
      toolsDisabled: outcome.toolsDisabled,
      budgetExhausted: outcome.budgetExhausted,
    })

  } catch (e: any) {
    console.error('AI chat failed:', e)

return NextResponse.json({ error: e?.message || String(e) }, { status: 500 })
  }
}
