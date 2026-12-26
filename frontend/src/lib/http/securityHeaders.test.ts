import { describe, expect, it } from 'vitest'

import nextConfig from '../../../next.config'

describe('headers of every answer', () => {
  it('pins the base address and who may frame a page', async () => {
    const [all] = await nextConfig.headers!()
    const value = (key: string) => all.headers.find((h: { key: string }) => h.key === key)?.value

    expect(all.source).toBe('/(.*)')
    expect(value('Content-Security-Policy')).toBe("base-uri 'self'; frame-ancestors 'self'")
    expect(value('X-Frame-Options')).toBe('SAMEORIGIN')
  })
})
