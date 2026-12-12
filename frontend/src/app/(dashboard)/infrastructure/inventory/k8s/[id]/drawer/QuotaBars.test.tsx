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

  it('names the resources in words and units people read, without the quota\'s name when it is the only one', () => {
    renderWithProviders(<QuotaBars bars={[
      { resource: 'pods', quota: 'proxcenter-quota', label: 'proxcenter-quota: pods', used: '0', hard: '50', ratio: 0 },
      { resource: 'requests.cpu', quota: 'proxcenter-quota', label: 'proxcenter-quota: requests.cpu', used: '250m', hard: '4', ratio: 0.06 },
      { resource: 'requests.memory', quota: 'proxcenter-quota', label: 'proxcenter-quota: requests.memory', used: '512Mi', hard: '8Gi', ratio: 0.06 },
    ]} />)
    expect(screen.getAllByTestId('quota-bar').map(b => b.textContent)).toEqual(['Pods0 / 50', 'CPU (requests)0.25 / 4', 'Memory (requests)512 MB / 8 GB'])
    expect(screen.queryByText(/proxcenter-quota/)).toBeNull()
  })

  it('names the quota first when the bars belong to several', () => {
    renderWithProviders(<QuotaBars bars={[
      { resource: 'pods', quota: 'proxcenter-quota', label: 'proxcenter-quota: pods', used: '0', hard: '50', ratio: 0 },
      { resource: 'count/secrets', quota: 'team-limits', label: 'team-limits: count/secrets', used: '2', hard: '20', ratio: 0.1 },
    ]} />)
    expect(screen.getAllByTestId('quota-bar').map(b => b.textContent)).toEqual(['proxcenter-quota · Pods0 / 50', 'team-limits · count/secrets2 / 20'])
  })

  it('turns orange from 80 % and red when full', () => {
    expect(barColor(0.5)).toBe('success')
    expect(barColor(0.8)).toBe('warning')
    expect(barColor(1)).toBe('error')
  })
})
