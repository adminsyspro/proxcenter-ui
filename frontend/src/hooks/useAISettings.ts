import { useState, useEffect, useCallback, useRef } from 'react'

import { DEFAULT_ANTHROPIC_MODEL, DEFAULT_OPENAI_MODEL } from '@/lib/ai/providerModels'
import { ApiRequestError } from '@/lib/api/apiRequestError'
import { DEFAULT_OLLAMA_MODEL, type PreflightVerdict } from '@/lib/ai/qualifiedModels'

async function fetchJson(url: string, init?: RequestInit) {
  const r = await fetch(url, init)
  const text = await r.text()
  let json = null

  try {
    json = text ? JSON.parse(text) : null
  } catch {}

  if (!r.ok) throw new ApiRequestError(json?.error || text || `HTTP ${r.status}`, json)

  return json
}

interface AISettingsState {
  enabled: boolean
  provider: string
  ollamaUrl: string
  ollamaModel: string
  openaiKey: string
  openaiBaseUrl: string
  openaiModel: string
  anthropicKey?: string
  anthropicModel?: string
}

const defaultSettings: AISettingsState = {
  enabled: false,
  provider: 'ollama',
  ollamaUrl: 'http://localhost:11434',
  ollamaModel: DEFAULT_OLLAMA_MODEL,
  openaiKey: '',
  openaiBaseUrl: '',
  openaiModel: DEFAULT_OPENAI_MODEL,
  anthropicKey: '',
  anthropicModel: DEFAULT_ANTHROPIC_MODEL,
}

export function useAISettings() {
  const [settings, setSettings] = useState<AISettingsState>(defaultSettings)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState<{ type: 'success' | 'warning' | 'error'; message: string; details?: string[] } | null>(null)
  const [saving, setSaving] = useState(false)
  const [availableModels, setAvailableModels] = useState<string[]>([])

  // The provider whose list `availableModels` holds: right after a switch the
  // previous provider's list is still there, and the picker must not flag the
  // saved model as missing from it (#1606).
  const [modelsProvider, setModelsProvider] = useState<string | null>(null)

  // Per Ollama model: true / false when the server reports capabilities, null
  // when unknown (#459). A model without tool calling still works, but the
  // assistant then only sees the live snapshot, so the list must say so.
  const [modelToolCalling, setModelToolCalling] = useState<Record<string, boolean | null>>({})
  const [loadingModels, setLoadingModels] = useState(false)
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null)

  const loadSettings = useCallback(async () => {
    try {
      const res = await fetch('/api/v1/settings/ai')

      if (res.ok) {
        const json = await res.json()

        if (json?.data) {
          setSettings(s => ({ ...s, ...json.data }))
        }
      }
    } catch (e) {
      console.error('Failed to load AI settings', e)
    }
  }, [])

  const saveSettings = useCallback(async () => {
    setSaving(true)

    try {
      await fetchJson('/api/v1/settings/ai', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      })

      return { success: true } as const
    } catch (e: any) {
      return { success: false, error: e?.message, code: e?.body?.code as string | undefined } as const
    } finally {
      setSaving(false)
    }
  }, [settings])

  const testConnection = useCallback(async () => {
    setTesting(true)
    setTestResult(null)

    try {
      const res = await fetch('/api/v1/ai/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      })

      const json = await res.json()

      if (res.ok) {
        return {
          success: true,
          response: json.response,
          toolCalling: json.toolCalling ?? null,
          preflight: (json.preflight ?? null) as PreflightVerdict | null,
        } as const
      } else {
        return { success: false, error: json?.error, code: json?.code as string | undefined } as const
      }
    } catch (e: any) {
      return { success: false, error: e?.message } as const
    } finally {
      setTesting(false)
    }
  }, [settings])

  const loadModels = useCallback(async () => {
    const { provider, ollamaUrl, openaiKey, openaiBaseUrl, anthropicKey } = settings

    // Check required fields per provider
    if (provider === 'ollama' && !ollamaUrl) return
    if (provider === 'openai' && !openaiKey) return
    if (provider === 'anthropic' && !anthropicKey) return

    setLoadingModels(true)

    try {
      const res = await fetch('/api/v1/ai/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider, ollamaUrl, openaiKey, openaiBaseUrl, anthropicKey }),
      })

      const json = await res.json()

      if (json?.models?.length > 0) {
        setAvailableModels(json.models)
        setModelsProvider(provider)
        setModelToolCalling(json.toolCalling ?? {})
      }
    } catch (e) {
      console.error('Failed to load models', e)
    } finally {
      setLoadingModels(false)
    }
  }, [settings])

  // Load settings on mount
  useEffect(() => {
    void loadSettings()
  }, [loadSettings])

  // Debounced auto-load models when provider/URL/key change
  useEffect(() => {
    const { provider, ollamaUrl, openaiKey, anthropicKey } = settings

    // Clear models when conditions not met
    if (
      (provider === 'ollama' && !ollamaUrl) ||
      (provider === 'openai' && !openaiKey) ||
      (provider === 'anthropic' && !anthropicKey)
    ) {
      setAvailableModels([])
      setModelsProvider(null)
      setModelToolCalling({})

      return
    }

    if (debounceRef.current) clearTimeout(debounceRef.current)

    debounceRef.current = setTimeout(() => {
      void loadModels()
    }, 500)

    return () => {
      if (debounceRef.current) clearTimeout(debounceRef.current)
    }
  }, [settings.provider, settings.ollamaUrl, settings.openaiKey, settings.openaiBaseUrl, settings.anthropicKey, loadModels])

  return {
    settings,
    setSettings,
    testing,
    testResult,
    setTestResult,
    saving,
    availableModels,
    modelsProvider,
    modelToolCalling,
    loadingModels,
    loadSettings,
    saveSettings,
    testConnection,
    loadModels,
  }
}
