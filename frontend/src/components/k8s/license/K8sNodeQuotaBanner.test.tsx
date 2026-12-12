import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '@testing-library/react'
import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'

import K8sNodeQuotaBanner from './K8sNodeQuotaBanner'

afterEach(() => cleanup())

describe('K8sNodeQuotaBanner', () => {
  it('says nothing below 80 % of the quantity', () => {
    const { container } = renderWithProviders(<K8sNodeQuotaBanner figures={{ licensed: 50, used: 39 }} canRaise />)
    expect(container.textContent).toBe('')
  })
  it('says nothing while the figures are unknown', () => {
    const { container } = renderWithProviders(<K8sNodeQuotaBanner figures={null} canRaise />)
    expect(container.textContent).toBe('')
  })
  it('warns from 80 %, with how to raise the quantity', () => {
    renderWithProviders(<K8sNodeQuotaBanner figures={{ licensed: 50, used: 40 }} canRaise />)
    const alert = screen.getByRole('alert')
    expect(alert.className).toMatch(/Warning/)
    expect(alert.textContent).toContain('40 of 50 Kubernetes nodes licensed are in use.')
    expect(alert.textContent).toContain('Raise the quantity of the ProxCenter Kubernetes add-on')
    expect(screen.getByRole('link', { name: 'License settings' }).getAttribute('href')).toBe('/settings?tab=license')
  })
  it('at 100 % says that additions are refused and running clusters keep working', () => {
    renderWithProviders(<K8sNodeQuotaBanner figures={{ licensed: 10, used: 12 }} canRaise />)
    const alert = screen.getByRole('alert')
    expect(alert.className).toMatch(/Error/)
    expect(alert.textContent).toContain('12 Kubernetes nodes are in use for 10 licensed')
    expect(alert.textContent).toContain('Existing clusters keep working')
  })
  it('sends whoever cannot raise it to the administrator, without the settings link', () => {
    renderWithProviders(<K8sNodeQuotaBanner figures={{ licensed: 10, used: 9 }} canRaise={false} />)
    expect(screen.getByRole('alert').textContent).toContain('Ask your administrator')
    expect(screen.queryByRole('link')).toBeNull()
  })
  it('tells a tenant, without figures, that the licence is full and to ask its provider', () => {
    renderWithProviders(<K8sNodeQuotaBanner figures={null} full canRaise={false} />)
    const alert = screen.getByRole('alert')
    expect(alert.className).toMatch(/Error/)
    expect(alert.textContent).toBe('The Kubernetes node license is full: deploying or importing a cluster and adding workers are refused. Existing clusters keep working. Ask your ProxCenter administrator to raise it.')
    expect(alert.textContent).not.toMatch(/\d/)
  })
  it('says nothing to a tenant while the licence is not full', () => {
    const { container } = renderWithProviders(<K8sNodeQuotaBanner figures={null} full={false} canRaise={false} />)
    expect(container.textContent).toBe('')
  })
})
