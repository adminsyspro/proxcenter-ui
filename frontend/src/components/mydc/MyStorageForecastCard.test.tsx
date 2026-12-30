import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'

import MyStorageForecastCard from './MyStorageForecastCard'

const fetchMock = vi.fn()
const DAY = 86_400_000

/** One day per period, `perDay` MB more each day, ending today. */
function history(start: number, perDay: number, days = 10) {
  const now = Date.now()

  return {
    ok: true,
    json: async () => ({
      data: {
        periods: Array.from({ length: days }, (_, i) => ({
          periodStart: new Date(now - (days - 1 - i) * DAY).toISOString(),
          counters: { usedStorageMb: { max: 0, avg: 0, last: start + i * perDay } },
        })),
      },
    }),
  }
}

describe('MyStorageForecastCard', () => {
  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })
  afterEach(() => {
    cleanup()
    vi.unstubAllGlobals()
  })

  it('reads 30 days of usage history and dates the full quota', async () => {
    fetchMock.mockResolvedValue(history(1024, 1024))
    renderWithProviders(<MyStorageForecastCard vdcId="vdc-1" quotaMb={40 * 1024} usedMb={0} />)

    expect(await screen.findByText(/Full around .* \(in 30 days\)/)).toBeInTheDocument()
    const url = fetchMock.mock.calls[0][0] as string

    expect(url.startsWith('/api/v1/vdcs/vdc-1/usage/history?')).toBe(true)
    expect(new URLSearchParams(url.split('?')[1]).get('bucket')).toBe('day')
    expect(screen.getByText('10 GB of 40 GB (25 %)')).toBeInTheDocument()
    expect(screen.getByText(/Trend \+1\.0 GB per day/)).toBeInTheDocument()
  })

  it('calls a flat use stable', async () => {
    fetchMock.mockResolvedValue(history(2048, 0))
    renderWithProviders(<MyStorageForecastCard vdcId="v" quotaMb={4096} usedMb={2048} />)

    expect(await screen.findByText('No fill-up expected within a year')).toBeInTheDocument()
  })

  it('says the quota is reached', async () => {
    fetchMock.mockResolvedValue(history(4096, 0))
    renderWithProviders(<MyStorageForecastCard vdcId="v" quotaMb={4096} usedMb={4096} />)

    expect(await screen.findByText('Quota reached')).toBeInTheDocument()
  })

  it('has no date without a quota, nor without history', async () => {
    fetchMock.mockResolvedValue(history(1024, 100))
    renderWithProviders(<MyStorageForecastCard vdcId="v" quotaMb={null} usedMb={1024} />)
    expect(await screen.findByText('Storage without quota')).toBeInTheDocument()
    cleanup()

    fetchMock.mockResolvedValue({ ok: false, json: async () => ({}) })
    renderWithProviders(<MyStorageForecastCard vdcId="v" quotaMb={4096} usedMb={1024} />)
    expect(await screen.findByText('Not enough history yet (2 days at least)')).toBeInTheDocument()
    expect(screen.getByText('1.0 GB of 4.0 GB (25 %)')).toBeInTheDocument()
  })

  it('falls back on the usage it was given when the request fails', async () => {
    fetchMock.mockRejectedValue(new Error('offline'))
    renderWithProviders(<MyStorageForecastCard vdcId="v" quotaMb={4096} usedMb={2048} />)

    expect(await screen.findByText('2.0 GB of 4.0 GB (50 %)')).toBeInTheDocument()
  })
})
