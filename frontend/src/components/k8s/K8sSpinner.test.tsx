import { afterEach, describe, expect, it } from 'vitest'
import { cleanup, fireEvent } from '@testing-library/react'
import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'
import { Tooltip } from '@mui/material'
import K8sSpinner from './K8sSpinner'

afterEach(cleanup)

describe('K8sSpinner', () => {
  it('turns the Kubernetes logo, at the asked size, and reads as a busy indicator', () => {
    renderWithProviders(<K8sSpinner size={22} />)
    const spinner = screen.getByRole('progressbar')
    const logo = spinner.querySelector('img')
    expect(logo?.getAttribute('src')).toBe('/images/kubernetes-logo.svg')
    expect(logo?.getAttribute('alt')).toBe('')
    expect(logo?.getAttribute('width')).toBe('22')
    expect(spinner.getAttribute('aria-busy')).toBe('true')
    const rules = [...document.styleSheets].flatMap(sheet => [...sheet.cssRules].map(r => r.cssText))
    const own = rules.filter(r => [...logo!.classList].some(c => r.startsWith(`.${c}`)))
    expect(own.some(r => /animation:[^;]*\bk8sSpinnerTurn\b/.test(r))).toBe(true)
  })

  it('is 24 px by default and names what it waits for when told', () => {
    renderWithProviders(<K8sSpinner label="Loading pods" />)
    expect(screen.getByRole('progressbar', { name: 'Loading pods' }).querySelector('img')?.getAttribute('width')).toBe('24')
  })

  it('shows the tooltip it sits in', async () => {
    renderWithProviders(<Tooltip title="Integrating..."><K8sSpinner size={14} /></Tooltip>)
    fireEvent.mouseOver(screen.getByRole('progressbar'))
    expect(await screen.findByRole('tooltip')).toBeTruthy()
  })
})
