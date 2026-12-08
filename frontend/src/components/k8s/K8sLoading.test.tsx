import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '@testing-library/react'
import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import K8sLoading from './K8sLoading'

afterEach(cleanup)

describe('K8sLoading', () => {
  it('centres the turning logo both ways in the room it has, with its line under it', () => {
    renderWithProviders(<K8sLoading label="Loading…" />)
    const box = screen.getByTestId('k8s-loading')
    expect(box.getAttribute('role')).toBe('status')
    const style = getComputedStyle(box)
    expect([style.display, style.alignItems, style.justifyContent, style.flexDirection]).toEqual(['flex', 'center', 'center', 'column'])
    expect(screen.getByText('Loading…')).toBeTruthy()
  })
})
