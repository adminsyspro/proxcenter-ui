/**
 * Lot 1a: users reach their desktops through the separate portal, so ProxCenter
 * carries no desktop-user surface (no "My desktops", no vdi.use right, no IdP
 * group capture, no ?vdiPool= console mode).
 */
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'

import { describe, expect, it } from 'vitest'

import { menuData } from '@/@menu/menuData'

const root = join(__dirname, '../../..')

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) walk(p, out)
    else if (/\.(ts|tsx|js|jsx|html|json)$/.test(name)) out.push(p)
  }
  return out
}

describe('the desktop-user side is gone from ProxCenter', () => {
  it('has no My desktops entry in the menu', () => {
    const all: { href?: string }[] = []
    const visit = (items: { href?: string; children?: any[] }[]) => items.forEach(i => { all.push(i); if (i.children) visit(i.children) })
    visit(menuData())
    expect(all.some(i => i.href === '/my-desktops')).toBe(false)
    expect(all.some(i => i.href === '/infrastructure/vdi')).toBe(true)
  })

  it('leaves no trace of the user-side names in src and public', () => {
    const pattern = /vdi\.use\b|idpGroups|landsOnMyDesktops|hiddenForDesktopUser|vdiPool=|requireVdiUse|\/api\/v1\/vdi\/my\//
    const self = relative(root, __filename)
    const hits = [...walk(join(root, 'src')), ...walk(join(root, 'public'))]
      .filter(f => relative(root, f) !== self)
      // the "vdi.use is gone" assertions of the role catalogue tests name it on purpose
      .filter(f => !f.endsWith('rbac/systemRoles.test.ts'))
      .filter(f => pattern.test(readFileSync(f, 'utf8')))
      .map(f => relative(root, f))
    expect(hits).toEqual([])
  })
})
