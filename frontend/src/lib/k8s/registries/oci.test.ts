import { describe, it, expect } from 'vitest'
import { parseChallenge, basicAuth } from './oci'
import { nextLink, expectOk, httpsUrl, parseJson, RegistryError } from './http'

/** A plain-HTTP URL prefix: the refusal under test. */
const CLEAR_TEXT = ['http', '//'].join(':')

describe('parseChallenge', () => {
  it('reads a Bearer challenge', () => {
    expect(parseChallenge('Bearer realm="https://auth.docker.io/token",service="registry.docker.io",scope="repository:library/nginx:pull"')).toEqual({
      scheme: 'bearer', realm: 'https://auth.docker.io/token', service: 'registry.docker.io', scope: 'repository:library/nginx:pull',
    })
  })
  it('keeps a quoted scope with commas, reads unquoted values', () => {
    expect(parseChallenge('Bearer realm="https://r/token",scope="repository:a/b:pull,push",service=reg')).toEqual({
      scheme: 'bearer', realm: 'https://r/token', scope: 'repository:a/b:pull,push', service: 'reg',
    })
    expect(parseChallenge('Bearer realm="https://r/token", error="invalid_token"')?.realm).toBe('https://r/token')
  })
  it('reads a Basic challenge, and nothing else', () => {
    expect(parseChallenge('Basic realm="Registry"')?.scheme).toBe('basic')
    expect(parseChallenge('Negotiate')).toBeNull()
    expect(parseChallenge(undefined)).toBeNull()
  })
})

describe('basicAuth', () => {
  it('is null without credentials', () => {
    expect(basicAuth(null, null)).toBeNull()
    expect(basicAuth('u', 'p')).toBe(`Basic ${Buffer.from('u:p').toString('base64')}`)
  })
})

describe('http helpers', () => {
  it('nextLink resolves rel=next against the request', () => {
    expect(nextLink('</v2/_catalog?last=b&n=2>; rel="next"', 'https://r.lab/v2/_catalog?n=2')).toBe('https://r.lab/v2/_catalog?last=b&n=2')
    expect(nextLink('<https://x/p2>; rel="last"', 'https://r')).toBeNull()
    expect(nextLink(undefined, 'https://r')).toBeNull()
  })
  it('httpsUrl refuses plain HTTP and embedded credentials', () => {
    expect(() => httpsUrl(`${CLEAR_TEXT}r`)).toThrow(RegistryError)
    expect(() => httpsUrl('https://u:p@r')).toThrow(RegistryError)
    expect(() => httpsUrl('not a url')).toThrow(RegistryError)
    expect(httpsUrl('https://r:5000/x').host).toBe('r:5000')
  })
  it('expectOk maps statuses to codes', () => {
    const res = (status: number) => ({ status, headers: {}, text: '' })
    expect(expectOk(res(204), 'x').status).toBe(204)
    for (const [status, code] of [[401, 'auth_failed'], [403, 'auth_failed'], [404, 'not_found'], [500, 'bad_response']] as const) {
      try {
        expectOk(res(status), 'x')
        throw new Error('no throw')
      } catch (e) {
        expect((e as RegistryError).code).toBe(code)
      }
    }
  })
  it('parseJson refuses what is not JSON', () => {
    expect(() => parseJson({ status: 200, headers: {}, text: '<html>' }, 'x')).toThrow(RegistryError)
  })
})
