import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'

import type { GreenMetrics } from '../types'
import GreenMetricsCard from './GreenMetricsCard'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))

afterEach(cleanup)

function green(power: Partial<GreenMetrics['power']> = {}): GreenMetrics {
  return {
    power: { current: 282, max: 874, monthly: 203, yearly: 2473, ...power },
    co2: { hourly: 0.01, daily: 0.35, monthly: 10.5, yearly: 128, factor: 0.052, equivalentKmCar: 663, equivalentTrees: 5.1 },
    cost: { hourly: 0.05, daily: 1.2, monthly: 37, yearly: 445, pricePerKwh: 0.18, currency: 'EUR' },
    efficiency: { pue: 1.4, vmPerKw: 60.2, score: 80 },
  }
}

describe('GreenMetricsCard', () => {
  it('says the figures are estimates when no node was measured', () => {
    renderWithProviders(<GreenMetricsCard green={green({ measuredNodes: 0, totalNodes: 3 })} />)

    expect(screen.getByText('Estimations based on your infrastructure')).toBeTruthy()
  })

  it('keeps the estimate wording for an older server that sends no count', () => {
    renderWithProviders(<GreenMetricsCard green={green()} />)

    expect(screen.getByText('Estimations based on your infrastructure')).toBeTruthy()
  })

  it('says how many nodes were measured when RAPL answered (ui#1607)', () => {
    renderWithProviders(<GreenMetricsCard green={green({ measuredNodes: 2, totalNodes: 5 })} />)

    expect(screen.getByText('CPU and memory measured on 2/5 nodes (RAPL), everything else estimated')).toBeTruthy()
    expect(screen.getByText('282 W')).toBeTruthy()
  })
})
