import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup } from '@testing-library/react'
import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import frMessages from '@/messages/fr.json'

const warning = vi.fn()
vi.mock('@/contexts/ToastContext', () => ({ useToast: () => ({ warning, success: vi.fn(), error: vi.fn(), info: vi.fn() }) }))

import DemoBanner from './DemoBanner'
import DemoInterceptor from './DemoInterceptor'

beforeEach(() => { vi.stubEnv('NEXT_PUBLIC_DEMO_MODE', 'true'); warning.mockReset() })
afterEach(() => { cleanup(); vi.unstubAllEnvs(); vi.unstubAllGlobals() })

describe('demo mode in the reader\'s language', () => {
  it('says the data is simulated in the interface language', () => {
    renderWithProviders(<DemoBanner />, { locale: 'fr', messages: frMessages as Record<string, unknown> })
    expect(screen.getByText('Mode démo : les données affichées sont simulées et les actions sont en lecture seule.')).toBeTruthy()
  })

  it('warns that an action is disabled in the interface language', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ demo: true }), { status: 200, headers: { 'x-demo-mode': 'true', 'content-type': 'application/json' } })))
    renderWithProviders(<DemoInterceptor />, { locale: 'fr', messages: frMessages as Record<string, unknown> })
    await act(async () => { await window.fetch('/api/v1/anything', { method: 'POST' }) })
    expect(warning).toHaveBeenCalledWith('Cette action est désactivée en mode démo')
  })
})
