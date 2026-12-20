import { describe, expect, it } from 'vitest'

import { formatV2, parseSealed } from './format'

const LEGACY = 'AQEBAQEBAQEBAQEB.a9Y/UEec4h2COX2fT/FAGg==.taPhTb8Jh0LAiJiGdumQFyW/4cSdyCXFzXr1KzJodnk='

describe('sealed value format', () => {
  it('reads a legacy iv.tag.data value', () => {
    expect(parseSealed(LEGACY)).toEqual({ version: 'legacy' })
  })

  it('round-trips a data-key value', () => {
    const v = formatV2('0a1b2c3d', LEGACY)
    expect(v).toBe(`v2:0a1b2c3d:${LEGACY}`)
    expect(parseSealed(v)).toEqual({ version: 'v2', kid: '0a1b2c3d', payload: LEGACY })
  })

  it.each([
    ['empty kid', `v2::${LEGACY}`],
    ['uppercase kid', `v2:0A1B2C3D:${LEGACY}`],
    ['short kid', `v2:0a1b2c:${LEGACY}`],
    ['payload that is not iv.tag.data', 'v2:0a1b2c3d:not-sealed'],
    ['extra colon', `v2:0a1b2c3d:x:${LEGACY}`],
    ['unknown version', `v3:0a1b2c3d:${LEGACY}`],
    ['text with two dots', 'see the.docs.please'],
    ['empty', ''],
  ])('rejects %s', (_, value) => {
    expect(parseSealed(value)).toBeNull()
  })

  it('refuses to format a kid that is not 8 lowercase hex chars', () => {
    expect(() => formatV2('XYZ', LEGACY)).toThrow('invalid kid')
  })
})
