import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'

import en from '@/messages/en.json'

import KeyUnavailablePage from './page'

afterEach(cleanup)

describe('key unavailable page', () => {
  it('says the stored credentials cannot be opened and what the administrator checks', () => {
    render(
      <NextIntlClientProvider locale='en' messages={en as Record<string, unknown>}>
        <KeyUnavailablePage />
      </NextIntlClientProvider>,
    )
    expect(screen.getByRole('heading', { name: en.keyUnavailable.title })).toBeTruthy()
    expect(screen.getByText(en.keyUnavailable.body)).toBeTruthy()
  })

  it('tries the home page again', () => {
    const assign = vi.fn()
    vi.stubGlobal('location', { ...window.location, assign })
    render(
      <NextIntlClientProvider locale='en' messages={en as Record<string, unknown>}>
        <KeyUnavailablePage />
      </NextIntlClientProvider>,
    )
    fireEvent.click(screen.getByRole('button', { name: en.keyUnavailable.retry }))
    expect(assign).toHaveBeenCalledWith('/home')
    fireEvent.click(screen.getByRole('button', { name: en.keyUnavailable.recover }))
    expect(assign).toHaveBeenCalledWith('/settings?tab=tls')
    vi.unstubAllGlobals()
  })
})
