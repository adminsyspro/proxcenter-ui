import { describe, expect, it } from 'vitest'
import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import { UnifiedDiff } from './UnifiedDiff'

describe('UnifiedDiff', () => {
  it('shows removed and added lines with their signs, the counts, and folds the unchanged rest', () => {
    const before = Array.from({ length: 12 }, (_, i) => `line${i}`).join('\n')
    const after = before.replace('line10', 'LINE10')
    const { container } = renderWithProviders(<UnifiedDiff before={before} after={after} />)
    expect(screen.getByText('+1')).toBeTruthy()
    expect(screen.getByText('−1')).toBeTruthy()
    expect(screen.getByText('7 unchanged lines')).toBeTruthy()
    const lines = [...container.querySelectorAll('[data-diff-line]')].map(l => `${l.getAttribute('data-diff-line')}:${l.lastElementChild?.textContent}`)
    expect(lines).toEqual(['context:line7', 'context:line8', 'context:line9', 'removed:line10', 'added:LINE10', 'context:line11'])
  })
})
