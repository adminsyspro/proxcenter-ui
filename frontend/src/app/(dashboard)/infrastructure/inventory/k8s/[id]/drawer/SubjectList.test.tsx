import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import { fireEvent, renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import { SubjectList } from './SubjectList'

afterEach(cleanup)

const SUBJECTS = [
  { kind: 'ServiceAccount' as const, name: 'a', namespace: 'ci', key: 'sa:ci/a' },
  { kind: 'User' as const, name: 'alice', key: 'user:alice' },
  { kind: 'Group' as const, name: 'devs', key: 'group:devs' },
]

describe('SubjectList', () => {
  it('lists each subject and opens its rights', () => {
    const onOpenAccess = vi.fn()
    renderWithProviders(<SubjectList subjects={SUBJECTS} onOpenAccess={onOpenAccess} />)
    expect(screen.getByText('ci/a')).toBeInTheDocument()
    expect(screen.getByText('alice')).toBeInTheDocument()
    expect(screen.getByText('devs')).toBeInTheDocument()
    fireEvent.click(screen.getAllByRole('button', { name: /view rights/i })[0])
    expect(onOpenAccess).toHaveBeenCalledWith('sa:ci/a')
  })

  it('offers no button when the rights cannot be opened', () => {
    renderWithProviders(<SubjectList subjects={SUBJECTS} />)
    expect(screen.queryByRole('button', { name: /view rights/i })).toBeNull()
  })
})
