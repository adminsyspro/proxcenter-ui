import { describe, expect, it } from 'vitest'

import {
  ANTHROPIC_FALLBACK_MODELS,
  DEFAULT_ANTHROPIC_MODEL,
  DEFAULT_OPENAI_MODEL,
  OPENAI_DEFAULT_BASE_URL,
  OPENAI_FALLBACK_MODELS,
  openAiErrorMessage,
  openAiUsesResponses,
  pickerModels,
  reasoningOutputCap,
  responsesOutputText,
} from './providerModels'

describe('provider defaults (#1606)', () => {
  it('offers the defaults first in the fallback lists', () => {
    expect(OPENAI_FALLBACK_MODELS[0][0]).toBe(DEFAULT_OPENAI_MODEL)
    expect(ANTHROPIC_FALLBACK_MODELS[0][0]).toBe(DEFAULT_ANTHROPIC_MODEL)
  })

  // Shut down by the provider, or never existed: requests to them fail.
  it.each(['gpt-4.1-nano', 'gpt-4.1-mini', 'gpt-4.1', 'o3-mini', 'claude-sonnet-4-6-20250514', 'claude-opus-4-6-20250918'])(
    'no longer offers %s',
    model => {
      const offered = [...OPENAI_FALLBACK_MODELS, ...ANTHROPIC_FALLBACK_MODELS].map(([id]) => id)

      expect(offered).not.toContain(model)
      expect([DEFAULT_OPENAI_MODEL, DEFAULT_ANTHROPIC_MODEL]).not.toContain(model)
    },
  )
})

describe('openAiUsesResponses', () => {
  it('takes the Responses API on the OpenAI platform', () => {
    expect(openAiUsesResponses(OPENAI_DEFAULT_BASE_URL)).toBe(true)
    expect(openAiUsesResponses('https://api.openai.com/v1/')).toBe(true)
  })

  it('keeps Chat Completions for an OpenAI-compatible server', () => {
    expect(openAiUsesResponses('http://10.0.0.5:8000/v1')).toBe(false)
    expect(openAiUsesResponses('https://api.openai.com.proxy.lan/v1')).toBe(false)
  })

  it('keeps Chat Completions when the base URL does not parse', () => {
    expect(openAiUsesResponses('not a url')).toBe(false)
  })
})

describe('reasoningOutputCap', () => {
  it('never goes below 4096, so reasoning leaves room for the answer', () => {
    expect(reasoningOutputCap(150)).toBe(4096)
    expect(reasoningOutputCap(1500)).toBe(4096)
  })

  it('keeps a larger budget', () => {
    expect(reasoningOutputCap(8000)).toBe(8000)
  })
})

describe('responsesOutputText', () => {
  it('joins the output_text parts of the message items, past reasoning and calls', () => {
    const json = {
      output: [
        { type: 'reasoning', summary: [] },
        { type: 'function_call', name: 'x', arguments: '{}' },
        { type: 'message', content: [{ type: 'output_text', text: 'pve3 ' }, { type: 'refusal', refusal: 'no' }] },
        { type: 'message', content: [{ type: 'output_text', text: 'has the least.' }] },
      ],
    }

    expect(responsesOutputText(json)).toBe('pve3 has the least.')
  })

  it('answers empty for a reply without text', () => {
    expect(responsesOutputText({})).toBe('')
    expect(responsesOutputText({ output: [{ type: 'message' }] })).toBe('')
  })
})

describe('openAiErrorMessage', () => {
  it('reads the message OpenAI wrote', async () => {
    const res = new Response(JSON.stringify({ error: { message: "Unsupported parameter: 'max_tokens'" } }), { status: 400 })

    await expect(openAiErrorMessage(res)).resolves.toBe("Unsupported parameter: 'max_tokens'")
  })

  it('falls back to the status when the body says nothing', async () => {
    await expect(openAiErrorMessage(new Response('not json', { status: 502 }))).resolves.toBe('OpenAI error: 502')
  })
})

describe('pickerModels', () => {
  it('leaves the list alone when it carries the saved model', () => {
    expect(pickerModels(['a', 'b'], 'b', true)).toEqual({ models: ['a', 'b'], missing: false })
  })

  it('leaves the list alone with no saved model', () => {
    expect(pickerModels(['a'], undefined, true)).toEqual({ models: ['a'], missing: false })
    expect(pickerModels(['a'], '', true)).toEqual({ models: ['a'], missing: false })
  })

  it('appends the saved model and flags it once the provider listed without it', () => {
    expect(pickerModels(['gpt-6-luna'], 'gpt-4.1-nano', true)).toEqual({ models: ['gpt-6-luna', 'gpt-4.1-nano'], missing: true })
  })

  it('appends the saved model without flagging it before the provider list loads', () => {
    expect(pickerModels(['gpt-6-luna'], 'gpt-5.6-luna', false)).toEqual({ models: ['gpt-6-luna', 'gpt-5.6-luna'], missing: false })
  })

  it('does not mutate the list it is given', () => {
    const listed = ['a']

    pickerModels(listed, 'z', true)
    expect(listed).toEqual(['a'])
  })
})
