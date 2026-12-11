import { describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'

const { vdcTenant } = vi.hoisted(() => ({ vdcTenant: { value: false } }))
vi.mock('@/hooks/useIsVdcTenant', () => ({ useIsVdcTenant: () => vdcTenant.value }))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))

import NicFirewallControl from './NicFirewallControl'

describe('NicFirewallControl', () => {
  it('lets the provider and an MSP tenant switch the firewall', () => {
    vdcTenant.value = false
    const onChange = vi.fn()
    render(<NicFirewallControl checked={false} onChange={onChange} label="Firewall" />)

    const box = screen.getByRole('checkbox', { name: 'Firewall' })
    expect(box).not.toBeDisabled()
    fireEvent.click(box)
    expect(onChange).toHaveBeenCalledWith(true)
  })

  it('shows a vDC tenant the current flag read-only, with the reason', () => {
    vdcTenant.value = true
    render(<NicFirewallControl checked={false} onChange={vi.fn()} label="Firewall" />)

    const box = screen.getByRole('checkbox', { name: 'Firewall' })
    expect(box).toBeDisabled()
    expect(box).not.toBeChecked()
    expect(screen.getByLabelText('hardware.firewallManagedByProvider')).toBeInTheDocument()
  })

  it('shows a vDC tenant a new NIC filtered, as the server creates it', () => {
    vdcTenant.value = true
    render(<NicFirewallControl checked={false} onChange={vi.fn()} label="Firewall" variant="switch" newNic />)

    const toggle = screen.getByRole('switch', { name: 'Firewall' })
    expect(toggle).toBeDisabled()
    expect(toggle).toBeChecked()
  })
})
