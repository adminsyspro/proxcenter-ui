import { describe, expect, it } from 'vitest'

import { normalizeConfigIdLists } from './configIdList'

describe('normalizeConfigIdLists', () => {
  it('rewrites every separator PVE accepts as commas', () => {
    const body: Record<string, unknown> = { revert: 'tags; net0\tnet1', delete: 'ide2,, sata0\0' }
    expect(normalizeConfigIdLists(body)).toBeNull()
    expect(body).toEqual({ revert: 'tags,net0,net1', delete: 'ide2,sata0' })
  })

  it('splits on U+0085 as PVE does, so the key behind it is checked too', () => {
    const body: Record<string, unknown> = { delete: 'description\u0085cpulimit' }
    expect(normalizeConfigIdLists(body)).toBeNull()
    expect(body).toEqual({ delete: 'description,cpulimit' })
  })

  it('refuses a list that is not a string', () => {
    expect(normalizeConfigIdLists({ revert: ['net0'] })).toBe('revert must be a comma-separated list')
    expect(normalizeConfigIdLists({ delete: { 0: 'tags' } })).toBe('delete must be a comma-separated list')
  })

  it('leaves a body without lists untouched', () => {
    const body: Record<string, unknown> = { cores: 2 }
    expect(normalizeConfigIdLists(body)).toBeNull()
    expect(body).toEqual({ cores: 2 })
  })
})
