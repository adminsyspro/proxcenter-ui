import { describe, it, expect } from 'vitest'
import { devWsHost } from './XTermShell'

describe('devWsHost', () => {
  it('sends a dev page to ws-proxy on the next port', () => {
    expect(devWsHost({ hostname: 'localhost', port: '3000' }, true)).toBe('localhost:3001')
    expect(devWsHost({ hostname: 'localhost', port: '3770' }, true)).toBe('localhost:3771')
  })
  it('keeps the page host in production, and without a port', () => {
    expect(devWsHost({ hostname: 'localhost', port: '3000' }, false)).toBeNull()
    expect(devWsHost({ hostname: 'pc.lab', port: '' }, true)).toBeNull()
  })
})
