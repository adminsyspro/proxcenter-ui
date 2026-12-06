import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, screen } from '@testing-library/react'
import { renderWithProviders } from '@/__tests__/setup/renderWithProviders'
import { PublisherBadges } from './PublisherBadges'

afterEach(cleanup)

describe('PublisherBadges', () => {
  it('shows each trust mark as an icon named by its label', () => {
    renderWithProviders(<PublisherBadges verified signed />)
    expect(screen.getByRole('img', { name: 'Verified publisher' }).className).toContain('ri-verified-badge-fill')
    expect(screen.getByRole('img', { name: 'Signed' }).className).toContain('ri-key-2-fill')
  })

  it('shows only the marks the chart has', () => {
    renderWithProviders(<PublisherBadges signed />)
    expect(screen.queryByRole('img', { name: 'Verified publisher' })).toBeNull()
    expect(screen.getByRole('img', { name: 'Signed' })).toBeTruthy()
  })

  it('renders nothing without a mark', () => {
    const { container } = renderWithProviders(<PublisherBadges />)
    expect(container.textContent).toBe('')
    expect(screen.queryAllByRole('img')).toHaveLength(0)
  })
})
