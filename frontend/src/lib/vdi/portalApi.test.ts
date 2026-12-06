/** The support URL of a portal is stored normalized, so the broker's answer keeps its https:// pattern. */
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/db/prisma', () => ({ prisma: {} }))

import { portalPatchSchema } from './portalApi'

const parse = (supportUrl: string | null) => portalPatchSchema.safeParse({ supportUrl })

describe('portalPatchSchema supportUrl', () => {
  it('stores the normalized href', () => {
    expect(parse('HTTPS://Help.Example.com/a b')).toMatchObject({ success: true, data: { supportUrl: 'https://help.example.com/a%20b' } })
    expect(parse('https://@help.example.com')).toMatchObject({ success: true, data: { supportUrl: 'https://help.example.com/' } })
  })

  it('keeps clearing and refusing as before', () => {
    expect(parse('')).toMatchObject({ success: true, data: { supportUrl: null } })
    expect(parse(null)).toMatchObject({ success: true, data: { supportUrl: null } })
    for (const bad of ['http://x.example', 'javascript:alert(1)', 'https://u:p@x.example', 'https://u@x.example']) expect(parse(bad).success, bad).toBe(false)
  })
})
