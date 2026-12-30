/**
 * A Proxmox connection that reaches its nodes as root is pointed to the
 * restricted account (roadmap#107): one line under the SSH user, gone as soon
 * as another user is entered, and never shown for a migration source.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup } from '@testing-library/react'

import { fireEvent, renderWithProviders, screen } from '@/__tests__/setup/renderWithProviders'

vi.mock('@/contexts/LicenseContext', () => ({
  useLicense: () => ({ hasFeature: () => false }),
  Features: { VMWARE_MIGRATION: 'vmware_migration' },
}))
vi.mock('@/contexts/TenantContext', () => ({
  useTenant: () => ({ isProvider: false, currentTenant: { id: 'default' }, tenants: [] }),
}))

import ConnectionDialog from './ConnectionDialog'

const HINT = /root gives ProxCenter full control of this node/

function openSsh(type: 'pve' | 'pbs' | 'vmware', sshUser: string) {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ data: [] }) })))
  renderWithProviders(
    <ConnectionDialog
      open onClose={vi.fn()} onSave={vi.fn()} type={type} mode="edit"
      initialData={{ id: 'conn-1', name: 'C', baseUrl: 'https://10.0.0.11:8006', sshEnabled: true, sshPort: 22, sshUser, sshAuthMethod: 'key', sshKeyConfigured: true } as any}
    />,
  )
  fireEvent.click(screen.getByRole('tab', { name: /SSH/ }))
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('ConnectionDialog restricted account hint', () => {
  it('points a root Proxmox connection to the SSH commands settings', () => {
    openSsh('pve', 'root')

    expect(screen.getByText(HINT)).toBeTruthy()
    expect(screen.getByRole('link', { name: 'Settings > SSH commands' }).getAttribute('href')).toBe('/settings?tab=ssh-commands')
  })

  it('says it for a Backup Server too', () => {
    openSsh('pbs', 'root')

    expect(screen.getByText(HINT)).toBeTruthy()
  })

  it('goes away once a dedicated user is entered', () => {
    openSsh('pve', 'root')
    fireEvent.change(screen.getByDisplayValue('root'), { target: { value: 'proxcenter' } })

    expect(screen.queryByText(HINT)).toBeNull()
  })

  it('stays out of a migration source, whose root is not ProxCenter to restrict', () => {
    openSsh('vmware', 'root')

    expect(screen.queryByText(HINT)).toBeNull()
  })
})
