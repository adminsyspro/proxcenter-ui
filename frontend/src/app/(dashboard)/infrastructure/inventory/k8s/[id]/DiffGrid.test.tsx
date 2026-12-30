import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '@testing-library/react'
import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import { DiffGrid } from './DiffGrid'

afterEach(() => cleanup())

describe('DiffGrid', () => {
  it('keeps two equal columns whatever the length of a line, the full line in its title', () => {
    const long = `key: ${'x'.repeat(500)}`
    const { container } = renderWithProviders(
      <DiffGrid rows={[{ type: 'changed', left: long, right: 'key: y' }, { type: 'same', left: 'a: 1', right: 'a: 1' }]} leftLabel="Before" rightLabel="After" />,
    )
    const grids = Array.from(container.querySelectorAll('div')).filter(d => getComputedStyle(d).display === 'grid')
    expect(grids).toHaveLength(2)
    for (const g of grids) expect(getComputedStyle(g).gridTemplateColumns).toBe('minmax(0px, 1fr) minmax(0px, 1fr)')
    expect(screen.getByTitle(long).textContent).toBe(long)
    expect(screen.getByText('Before')).toBeTruthy()
    expect(screen.getByText('After')).toBeTruthy()
  })
})
