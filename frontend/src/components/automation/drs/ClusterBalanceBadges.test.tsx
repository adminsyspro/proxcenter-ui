/**
 * The load spread chip and the stall line of a DRS cluster card.
 *
 * next-intl is mocked to echo the key with its values, so the assertions read
 * what the card asks the translation for.
 */
import React from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key} ${JSON.stringify(values)}` : key
}))

import { LoadSpreadChip, StallNote } from './ClusterBalanceBadges'

afterEach(() => cleanup())

describe('LoadSpreadChip', () => {
  it('shows the engine spread, toned against the threshold', () => {
    render(<LoadSpreadChip spread={{ spread: 11.24, domains: 1 }} threshold={6} />)

    const chip = screen.getByTestId('load-spread')

    expect(chip).toHaveTextContent('11.2')
    expect(chip).toHaveAttribute('data-tone', 'warning')
  })

  it('stays green within the threshold and red past twice it', () => {
    const { rerender } = render(<LoadSpreadChip spread={{ spread: 4, domains: 1 }} threshold={6} />)

    expect(screen.getByTestId('load-spread')).toHaveAttribute('data-tone', 'success')
    rerender(<LoadSpreadChip spread={{ spread: 30, domains: 2 }} threshold={6} />)
    expect(screen.getByTestId('load-spread')).toHaveAttribute('data-tone', 'error')
  })

  it('keeps an empty slot when the engine published no spread', () => {
    render(<LoadSpreadChip spread={null} threshold={6} />)

    expect(screen.queryByTestId('load-spread')).toBeNull()
    expect(screen.getByTestId('load-spread-empty')).toBeInTheDocument()
  })
})

describe('StallNote', () => {
  it('renders nothing when the cluster is not stalled', () => {
    const { container } = render(<StallNote stall={null} />)

    expect(container).toBeEmptyDOMElement()
  })

  it('names the source nodes and every reason with its count', () => {
    render(
      <StallNote
        stall={{
          sourceNodes: ['RBX10-3'],
          reasons: [
            { key: 'stallLocalDisks', count: 7 },
            { key: 'stallTooLarge', count: 2 }
          ]
        }}
      />
    )

    const note = screen.getByTestId('stall-note')

    expect(note).toHaveTextContent('drsPage.stallSummary')
    expect(note).toHaveTextContent('"nodes":"RBX10-3"')
    expect(note).toHaveTextContent('drsPage.stallLocalDisks {\\"count\\":7}')
    expect(note).toHaveTextContent('drsPage.stallTooLarge {\\"count\\":2}')
  })
})
