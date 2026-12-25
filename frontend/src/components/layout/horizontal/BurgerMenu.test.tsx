import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  rbac: {} as Record<string, unknown>,
  licence: {} as Record<string, unknown>,
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }), usePathname: () => '/home' }))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))
vi.mock('@/contexts/RBACContext', () => ({ useRBAC: () => m.rbac }))
vi.mock('@/contexts/LicenseContext', () => ({ useLicense: () => m.licence }))
vi.mock('@/contexts/TenantContext', () => ({ useTenant: () => ({ currentTenant: { id: 'default' }, loading: false }) }))
vi.mock('@/hooks/useMyVdcs', () => ({ useMyVdcs: () => ({ hasVdc: false, loading: false }) }))
vi.mock('@/@menu/menuData', () => ({
  menuData: () => [
    { label: 'home', href: '/home' },
    {
      label: 'infrastructure', isSection: true, children: [
        { label: 'inventory', href: '/inventory', permissions: ['vm.view'] },
        { label: 'vdi', href: '/vdi', permissions: ['vdi.manage'], requires: { globalPermission: true } },
        { label: 'my-vdc', href: '/my-vdc', requires: { hasVdc: true } },
        { label: 'paid', href: '/paid', requiredFeature: 'paid' },
      ],
    },
  ],
}))

import BurgerMenu from './BurgerMenu'

const show = () => render(<BurgerMenu anchorEl={document.body} open onClose={() => {}} />)

beforeEach(() => {
  m.rbac = {
    hasPermission: () => true, hasAnyPermission: () => true, hasGlobalPermission: () => true,
    scopeTypes: ['global'], isAdmin: true, loading: false,
  }
  m.licence = { hasFeature: () => true, loading: false }
})

afterEach(cleanup)

describe('the entries of the burger menu', () => {
  it('show what the rights over the whole tenant open, less what needs a vDC', () => {
    show()
    expect(screen.getByText('vdi')).toBeTruthy()
    expect(screen.queryByText('my-vdc')).toBeNull()
  })

  it('leave out a page of the whole tenant for a narrower right', () => {
    m.rbac.hasGlobalPermission = () => false
    show()
    expect(screen.getByText('inventory')).toBeTruthy()
    expect(screen.queryByText('vdi')).toBeNull()
  })

  it('show nothing before the rights are known', () => {
    m.rbac.loading = true
    show()
    expect(screen.queryByText('home')).toBeNull()
    expect(screen.queryByText('inventory')).toBeNull()
  })

  it('still show a page the licence does not open', () => {
    m.licence.hasFeature = () => false
    show()
    expect(screen.getByText('paid')).toBeTruthy()
  })
})
