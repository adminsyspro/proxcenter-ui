import { describe, expect, it } from 'vitest'

import { originIsOwn, trustedOriginsFromEnv, writeOriginRefusal, type WriteOriginInput } from './crossOrigin'

const NONE = new Set<string>()

function refusal(over: Partial<WriteOriginInput>) {
  return writeOriginRefusal({
    method: 'POST',
    secFetchSite: null,
    origin: null,
    host: 'pxc.example.com',
    forwardedHost: null,
    trustedOrigins: NONE,
    ...over,
  })
}

describe('writeOriginRefusal', () => {
  it.each(['GET', 'HEAD', 'OPTIONS', 'get'])('never checks a %s, wherever it comes from', (method) => {
    expect(refusal({ method, secFetchSite: 'cross-site', origin: 'https://evil.example' })).toBeNull()
  })

  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'post', 'PROPFIND'])('refuses a cross-site %s', (method) => {
    expect(refusal({ method, secFetchSite: 'cross-site', origin: 'https://evil.example' })).toBe('cross_site')
  })

  it('refuses a write from another origin of the same site', () => {
    expect(refusal({ secFetchSite: 'same-site', origin: 'https://apps.example.com' })).toBe('cross_site')
  })

  it('believes Sec-Fetch-Site over an Origin that names ProxCenter, a trusted one included', () => {
    expect(refusal({ secFetchSite: 'same-site', origin: 'https://pxc.example.com' })).toBe('cross_site')
    expect(refusal({ secFetchSite: 'cross-site', origin: 'http://localhost:3000', trustedOrigins: new Set(['http://localhost:3000']) })).toBe('cross_site')
  })

  it.each(['same-origin', 'none', 'Same-Origin'])('lets a write through when Sec-Fetch-Site is %s', (secFetchSite) => {
    expect(refusal({ secFetchSite, origin: 'https://pxc.example.com' })).toBeNull()
    expect(refusal({ secFetchSite })).toBeNull()
  })

  it('refuses a Sec-Fetch-Site value it does not know', () => {
    expect(refusal({ secFetchSite: 'whatever' })).toBe('cross_site')
  })

  it('lets through a caller that is not a browser: neither Sec-Fetch-Site nor Origin', () => {
    expect(refusal({})).toBeNull()
    expect(refusal({ secFetchSite: '' })).toBeNull()
  })

  describe('without Sec-Fetch-Site (plain HTTP outside localhost, older browsers)', () => {
    it('lets the UI write: Origin is the host the request reached', () => {
      expect(refusal({ origin: 'http://pxc.example.com' })).toBeNull()
      expect(refusal({ origin: 'http://10.0.0.5:3000', host: '10.0.0.5:3000' })).toBeNull()
      expect(refusal({ origin: 'http://PXC.example.com', host: 'pxc.Example.com' })).toBeNull()
    })

    it('refuses another host, a sibling sub-domain included', () => {
      expect(refusal({ origin: 'http://apps.example.com' })).toBe('foreign_origin')
      expect(refusal({ origin: 'http://pxc.example.com.evil.example' })).toBe('foreign_origin')
    })

    it('refuses another port of the same host when the request names its port', () => {
      expect(refusal({ origin: 'http://10.0.0.5:9999', host: '10.0.0.5:3000' })).toBe('foreign_origin')
      expect(refusal({ origin: 'http://10.0.0.5', host: '10.0.0.5:3000' })).toBe('foreign_origin')
    })

    it('reads the default port of the scheme in an Origin without one', () => {
      expect(refusal({ origin: 'https://pxc.example.com', host: 'pxc.example.com:443' })).toBeNull()
      expect(refusal({ origin: 'http://pxc.example.com', host: 'pxc.example.com:80' })).toBeNull()
      expect(refusal({ origin: 'https://pxc.example.com', host: 'pxc.example.com:80' })).toBe('foreign_origin')
    })

    it('reads a Host without a port as the default port: another port of the host is another origin', () => {
      // The shipped nginx on port 80 (`Host $host`), another application of the same host on 8080.
      expect(refusal({ origin: 'http://10.0.0.5:8080', host: '10.0.0.5', forwardedHost: '10.0.0.5' })).toBe('foreign_origin')
      expect(refusal({ origin: 'http://10.0.0.5', host: '10.0.0.5', forwardedHost: '10.0.0.5' })).toBeNull()
      expect(refusal({ origin: 'https://pxc.example.com:443', host: 'pxc.example.com' })).toBeNull()
    })

    it('needs the public URL when a reverse proxy dropped a published port from Host', () => {
      const behind = { origin: 'https://pxc.example.com:8443', host: 'pxc.example.com' }

      expect(refusal(behind)).toBe('foreign_origin')
      expect(refusal({ ...behind, trustedOrigins: new Set(['https://pxc.example.com:8443']) })).toBeNull()
    })

    it('accepts the public host a reverse proxy names in X-Forwarded-Host', () => {
      expect(refusal({ origin: 'https://pxc.example.com', host: 'frontend:3000', forwardedHost: 'pxc.example.com' })).toBeNull()
      expect(refusal({ origin: 'https://pxc.example.com', host: 'frontend:3000', forwardedHost: 'edge.example.net, pxc.example.com' })).toBeNull()
      expect(refusal({ origin: 'https://apps.example.com', host: 'frontend:3000', forwardedHost: 'pxc.example.com' })).toBe('foreign_origin')
    })

    it('reads an IPv6 host', () => {
      expect(refusal({ origin: 'http://[fd00::5]:3000', host: '[fd00::5]:3000' })).toBeNull()
      expect(refusal({ origin: 'http://[fd00::6]:3000', host: '[fd00::5]:3000' })).toBe('foreign_origin')
    })

    it.each(['null', 'not a url', 'file://', ''])('refuses the opaque or unreadable Origin "%s" unless it is absent', (origin) => {
      expect(refusal({ origin })).toBe(origin === '' ? null : 'foreign_origin')
    })

    it('refuses when the request carries no usable Host', () => {
      expect(refusal({ origin: 'http://pxc.example.com', host: null })).toBe('foreign_origin')
      expect(refusal({ origin: 'http://pxc.example.com', host: 'a b' })).toBe('foreign_origin')
    })
  })

  describe('trusted origins', () => {
    const trustedOrigins = new Set(['https://pxc.example.com:8443'])

    it('lets a trusted origin write whatever Host says, when the browser says nothing', () => {
      expect(refusal({ origin: 'https://pxc.example.com:8443', host: 'node1.example.com', trustedOrigins })).toBeNull()
      expect(refusal({ origin: 'https://PXC.example.com:8443/', host: 'frontend:3000', trustedOrigins })).toBeNull()
      expect(refusal({ origin: 'https://pxc.example.com:8443', secFetchSite: 'same-site', host: 'node1.example.com', trustedOrigins })).toBe('cross_site')
    })

    it('compares the whole origin, scheme and port included', () => {
      expect(refusal({ origin: 'http://pxc.example.com:8443', host: 'frontend:3000', trustedOrigins })).toBe('foreign_origin')
      expect(refusal({ origin: 'https://pxc.example.com:9443', host: 'frontend:3000', trustedOrigins })).toBe('foreign_origin')
    })
  })
})

describe('originIsOwn', () => {
  it('is the same comparison, for a WebSocket handshake', () => {
    expect(originIsOwn('https://pxc.example.com', 'pxc.example.com', null, NONE)).toBe(true)
    expect(originIsOwn('https://apps.example.com', 'pxc.example.com', null, NONE)).toBe(false)
    expect(originIsOwn('https://apps.example.com', 'frontend:3000', 'apps.example.com', NONE)).toBe(true)
    expect(originIsOwn('https://pxc.example.com', 'frontend:3000', null, new Set(['https://pxc.example.com']))).toBe(true)
  })

  it('matches any port of a Host without one only when asked to (a WebSocket, which carries no cookie of its own)', () => {
    expect(originIsOwn('https://pxc.example.com:8443', 'pxc.example.com', null, NONE)).toBe(false)
    expect(originIsOwn('https://pxc.example.com:8443', 'pxc.example.com', null, NONE, { portlessHostAnyPort: true })).toBe(true)
    expect(originIsOwn('https://pxc.example.com:8443', 'pxc.example.com:443', null, NONE, { portlessHostAnyPort: true })).toBe(false)
  })
})

describe('trustedOriginsFromEnv', () => {
  it('reads NEXTAUTH_URL and APP_URL as origins', () => {
    const got = trustedOriginsFromEnv({ NEXTAUTH_URL: ' https://pxc.example.com/ ', APP_URL: 'https://PXC.example.com:8443/some/path' })

    expect([...got].sort()).toEqual(['https://pxc.example.com', 'https://pxc.example.com:8443'])
    expect([...trustedOriginsFromEnv({ NEXTAUTH_URL: 'http://10.0.0.5:3000', APP_URL: 'http://10.0.0.5:3000' })]).toEqual(['http://10.0.0.5:3000'])
  })

  it('skips what is not an http(s) URL', () => {
    for (const bad of ['pxc.example.com', '', 'null', '*', 'file:///etc', 'ftp://x']) {
      expect(trustedOriginsFromEnv({ NEXTAUTH_URL: bad, APP_URL: bad }).size).toBe(0)
    }
    expect(trustedOriginsFromEnv({}).size).toBe(0)
  })
})
