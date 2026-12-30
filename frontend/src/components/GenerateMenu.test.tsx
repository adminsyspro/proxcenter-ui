/**
 * The sidebar lists no entry before the user's rights are known, then only
 * the entries those rights open. It used to list everything while loading,
 * which showed a restricted user every page of the product for a moment.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, screen } from '@testing-library/react'

import type { ReactNode } from 'react'

import type { MenuAccess } from '@menu/menuAccess'
import type { MenuDataItem } from '@menu/types'

const state = vi.hoisted(() => ({ access: {} as MenuAccess }))

vi.mock('@menu/menuAccess', async importOriginal => ({
  ...(await importOriginal<typeof import('@menu/menuAccess')>()),
  useMenuAccess: () => state.access,
}))

const { Item, Group } = vi.hoisted(() => ({
  Item: ({ children }: { children?: ReactNode }) => <li>{children}</li>,
  Group: ({ label, children }: { label?: ReactNode; children?: ReactNode }) => (
    <li><span>{label}</span><ul>{children}</ul></li>
  ),
}))

vi.mock('@menu/vertical-menu', () => ({ MenuItem: Item, SubMenu: Group, MenuSection: Group }))
vi.mock('@menu/horizontal-menu', () => ({ MenuItem: Item, SubMenu: Group }))

import { GenerateHorizontalMenu, GenerateVerticalMenu } from './GenerateMenu'

const menu: MenuDataItem[] = [
  { label: 'Dashboard', href: '/home' },
  {
    label: 'Infrastructure',
    isSection: true,
    children: [
      { label: 'Inventory', href: '/inventory', permissions: ['vm.view'] },
      { label: 'Topology', href: '/topology', permissions: ['vm.view'], requires: { infraScope: true } },
      { label: 'Ceph', href: '/ceph', permissions: ['storage.view'] },
    ],
  },
  {
    label: 'Security',
    isSection: true,
    children: [{ label: 'Users', href: '/users', permissions: ['admin.users'] }],
  },
  { label: 'Alerts', href: '/alerts', requiredFeature: 'alerts' },
  {
    label: 'Automation',
    children: [{ label: 'DRS', href: '/drs', requiredFeature: 'drs' }],
  },
]

const restricted = (ready: boolean): MenuAccess => ({
  ready,
  hasAnyPermission: perms => !perms || perms.length === 0 || perms.includes('vm.view'),
  hasGlobalPermission: () => true,
  hasFeature: () => false,
  hasVdc: false,
  isProviderTenant: true,
  isVdcTenant: false,
  infraScoped: false,
})

const ALL = ['Dashboard', 'Infrastructure', 'Inventory', 'Topology', 'Ceph', 'Security', 'Users', 'Alerts', 'Automation', 'DRS']

afterEach(() => cleanup())

describe('GenerateVerticalMenu', () => {
  beforeEach(() => { state.access = restricted(false) })

  it('lists no entry while the rights load, placeholders only', () => {
    const { container } = render(<ul><GenerateVerticalMenu menuData={menu} /></ul>)
    for (const label of ALL) expect(screen.queryByText(label)).not.toBeInTheDocument()
    expect(container.querySelector('[data-menu-placeholder]')).toBeInTheDocument()
  })

  it('then lists only what the rights open', () => {
    state.access = restricted(true)
    const { container } = render(<ul><GenerateVerticalMenu menuData={menu} /></ul>)
    for (const label of ['Dashboard', 'Infrastructure', 'Inventory']) expect(screen.getByText(label)).toBeInTheDocument()
    for (const label of ['Topology', 'Ceph', 'Security', 'Users', 'Alerts', 'Automation', 'DRS']) {
      expect(screen.queryByText(label)).not.toBeInTheDocument()
    }
    expect(container.querySelector('[data-menu-placeholder]')).not.toBeInTheDocument()
  })

  it('shows a licensed group with its children', () => {
    state.access = { ...restricted(true), hasFeature: () => true }
    render(<ul><GenerateVerticalMenu menuData={menu} /></ul>)
    for (const label of ['Alerts', 'Automation', 'DRS']) expect(screen.getByText(label)).toBeInTheDocument()
  })

  it('hides a section whose own permissions are missing', () => {
    state.access = { ...restricted(true), hasAnyPermission: perms => !perms?.includes('infra.section') }
    render(<ul><GenerateVerticalMenu menuData={[{ ...menu[1], permissions: ['infra.section'] }]} /></ul>)
    expect(screen.queryByText('Infrastructure')).not.toBeInTheDocument()
  })
})

describe('GenerateHorizontalMenu', () => {
  it('lists no entry while the rights load', () => {
    state.access = restricted(false)
    render(<ul><GenerateHorizontalMenu menuData={menu} /></ul>)
    for (const label of ALL) expect(screen.queryByText(label)).not.toBeInTheDocument()
  })

  it('then lists only what the rights open', () => {
    state.access = { ...restricted(true), hasFeature: () => true }
    render(<ul><GenerateHorizontalMenu menuData={menu} /></ul>)
    for (const label of ['Dashboard', 'Alerts', 'Automation', 'DRS']) expect(screen.getByText(label)).toBeInTheDocument()
    expect(screen.queryByText('Users')).not.toBeInTheDocument()
  })
})
