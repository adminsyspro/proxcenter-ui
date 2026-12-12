import { afterEach, describe, expect, it } from 'vitest'
import { cleanup } from '@testing-library/react'

import { renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'

import { PlacementAlerts } from './PlacementTable'

afterEach(cleanup)

describe('PlacementAlerts', () => {
  it('says which host lacks room on a thick datastore, which hosts share the control plane or run out of memory', () => {
    renderWithProviders(
      <PlacementAlerts vmDatastore="ZFS-Pool" diskShortfalls={[{ host: 'pve1-dr', needGiB: 60, availGiB: 43 }]} sharedControlPlaneHosts={['pve2']} overloadedHosts={['pve3']} />,
    )
    expect(screen.getByText(/ZFS-Pool may lack space for the disks placed there: pve1-dr \(60 GB needed, 43 GB free\)/)).toBeTruthy()
    expect(screen.getByText(/pve2 would carry several control-plane nodes/)).toBeTruthy()
    expect(screen.getByText(/Memory of pve3 would pass 90%/)).toBeTruthy()
  })

  it('shows nothing when the placement is sound', () => {
    const { container } = renderWithProviders(<PlacementAlerts vmDatastore="ZFS-Pool" diskShortfalls={[]} sharedControlPlaneHosts={[]} overloadedHosts={[]} />)
    expect(container.querySelector('.MuiAlert-root')).toBeNull()
  })
})
