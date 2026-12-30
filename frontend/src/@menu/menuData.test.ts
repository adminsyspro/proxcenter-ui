import { describe, it, expect } from 'vitest'

import { menuData } from './menuData'

interface MenuNode {
  href?: string
  permissions?: string[]
  requires?: { globalPermission?: boolean }
  orElse?: unknown[]
  children?: MenuNode[]
}

const findByHref = (items: MenuNode[], href: string): MenuNode | null => {
  for (const item of items) {
    if (item.href === href) return item
    const hit = item.children && findByHref(item.children, href)

    if (hit) return hit
  }

  return null
}

describe('menuData permissions', () => {
  // A role that lacks the page's view permission must not see the entry:
  // the page would open and every API call behind it would answer 403.
  it.each([
    ['/operations/reports', 'reports.view'],
    ['/operations/task-center', 'tasks.view'],
    ['/security/compliance', 'admin.compliance'],
    // Their APIs all answer 403 without connection.view (ui#1540).
    ['/operations/availability', 'connection.view'],
    ['/operations/changes', 'connection.view'],
    ['/operations/alerts', 'connection.view'],
  ])('%s requires %s', (href, permission) => {
    const item = findByHref(menuData(), href)

    expect(item).not.toBeNull()
    expect(item?.permissions).toContain(permission)
  })

  // roadmap#285: its routes refuse vdi.manage on less than the whole tenant.
  it('/infrastructure/vdi requires vdi.manage over the whole tenant', () => {
    expect(findByHref(menuData(), '/infrastructure/vdi')).toMatchObject({ permissions: ['vdi.manage'], requires: { globalPermission: true } })
  })

  it('/automation/templates opens for its VDI tab too, by the gate of the VDI page', () => {
    const vdi = findByHref(menuData(), '/infrastructure/vdi')
    expect(findByHref(menuData(), '/automation/templates')?.orElse).toEqual([{ permissions: vdi?.permissions, requiredFeature: 'vdi', requires: vdi?.requires }])
  })
})
