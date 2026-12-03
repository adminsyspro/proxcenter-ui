import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '@testing-library/react'
import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import { QuotaBars, barColor } from './QuotaBars'

afterEach(cleanup)

describe('QuotaBars', () => {
  it('draws one bar per resource with what is used out of the limit', () => {
    renderWithProviders(<QuotaBars bars={[{ label: 'pods', used: '20', hard: '20', ratio: 1 }, { label: 'requests.cpu', used: '1', hard: '4', ratio: 0.25 }]} />)
    expect(screen.getByText('pods')).toBeInTheDocument()
    expect(screen.getByText('20 / 20')).toBeInTheDocument()
    expect(screen.getAllByRole('progressbar')).toHaveLength(2)
    expect(screen.getAllByRole('progressbar')[0]).toHaveAttribute('aria-valuenow', '100')
  })

  it('shows a value it cannot measure without a bar', () => {
    renderWithProviders(<QuotaBars bars={[{ label: 'count/jobs', used: '0', hard: '0', ratio: null }]} />)
    expect(screen.getByText('0 / 0')).toBeInTheDocument()
    expect(screen.queryByRole('progressbar')).toBeNull()
  })

  it('turns orange from 80 % and red when full', () => {
    expect(barColor(0.5)).toBe('success')
    expect(barColor(0.8)).toBe('warning')
    expect(barColor(1)).toBe('error')
  })
})
