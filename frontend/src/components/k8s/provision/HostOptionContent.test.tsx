import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '@testing-library/react'

import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'

import { HostOptionContent } from './HostOptionContent'

afterEach(cleanup)

const GiB = 1024 ** 3

describe('HostOptionContent', () => {
  it('shows a Proxmox host with its logo, its CPU and its memory in use', () => {
    const { container } = renderWithProviders(<HostOptionContent host={{ node: 'pve3', cpu: 0.237, mem: 13.5 * GiB, maxmem: 23.5 * GiB }} />)
    expect(screen.getByText('pve3')).toBeTruthy()
    expect(screen.getByText('CPU: 24% · RAM: 57%')).toBeTruthy()
    expect(container.querySelector('img')?.getAttribute('src')).toMatch(/proxmox-logo/)
  })

  it('leaves out a figure Proxmox did not give', () => {
    renderWithProviders(<HostOptionContent host={{ node: 'pve2', mem: 5 * GiB, maxmem: 10 * GiB }} />)
    expect(screen.getByText('RAM: 50%')).toBeTruthy()
    cleanup()
    renderWithProviders(<HostOptionContent host={{ node: 'pve9' }} />)
    expect(screen.getByText('pve9')).toBeTruthy()
    expect(screen.queryByText(/CPU|RAM/)).toBeNull()
  })
})
