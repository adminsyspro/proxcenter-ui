import { fireEvent } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { renderWithProviders } from '@/__tests__/setup/renderWithProviders'
import { withWindowWidth } from '@/__tests__/setup/viewport'
import { vmRowsFixture } from '@/__tests__/fixtures/vmRows'
import VmsTable from '@/components/VmsTable'

// The two icons a phone shows on a row, for the rights of the user.
const rbac = vi.hoisted(() => ({ rights: [] as string[] }))
vi.mock('@/contexts/RBACContext', () => {
  const hasPermission = (p: string) => rbac.rights.includes(p)

  return { useRBAC: () => ({ hasPermission }) }
})
vi.mock('@/contexts/TenantContext', () => ({ useTenant: () => ({ loading: false, isFullClusterView: true }) }))
vi.mock('@/contexts/LicenseContext', () => ({ useLicense: () => ({ isEnterprise: false, hasFeature: () => false, loading: false }) }))
vi.mock('@/hooks/useRefreshInterval', () => ({ useRefreshInterval: () => 60000 }))

withWindowWidth(400)

it.each([
  { rights: ['vm.view'], status: 'running', enabled: [] },
  { rights: ['vm.stop'], status: 'running', enabled: ['ri-shut-down-line'] },
  { rights: ['vm.console'], status: 'running', enabled: ['ri-terminal-box-line'] },
  { rights: ['vm.start'], status: 'stopped', enabled: ['ri-play-fill'] },
  { rights: ['vm.start'], status: 'paused', enabled: [] },
])('offers $enabled to $rights on a $status guest', ({ rights, status, enabled }) => {
  rbac.rights = rights
  const { container } = renderWithProviders(<VmsTable vms={[{ ...vmRowsFixture[0], status }]} showActions onVmAction={vi.fn()} />)
  const buttons = [...container.querySelectorAll<HTMLButtonElement>('[data-field="actions"] button')]

  expect(buttons).toHaveLength(2)
  expect(buttons.filter(b => !b.disabled).map(b => b.querySelector('i')!.className)).toEqual(enabled)
})

it.each([
  { status: 'running', action: 'shutdown' },
  { status: 'paused', action: 'resume' },
  { status: 'stopped', action: 'start' },
])('runs $action on a $status guest', ({ status, action }) => {
  rbac.rights = ['vm.start', 'vm.stop', 'vm.suspend']
  const onVmAction = vi.fn()
  const vm = { ...vmRowsFixture[0], status }
  const { container } = renderWithProviders(<VmsTable vms={[vm]} showActions onVmAction={onVmAction} />)
  fireEvent.click(container.querySelector('[data-field="actions"] button')!)

  expect(onVmAction).toHaveBeenCalledWith(expect.objectContaining({ id: vm.id }), action)
})
