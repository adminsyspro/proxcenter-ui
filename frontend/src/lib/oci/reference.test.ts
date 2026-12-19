import { describe, expect, it } from 'vitest'

import { isOciFilename, isOciImageReference, isOciRepository, isOciTag } from './reference'

describe('isOciRepository', () => {
  it.each([
    'nginx',
    'library/nginx',
    'docker.io/library/alpine',
    'ghcr.io/home-assistant/home-assistant',
    'registry.example.com:5000/team/app',
    'Registry.Example.com/team/app',
    'localhost:5000/app',
    'my-org/my_app.v2',
    'a__b/c--d',
  ])('accepts %s', value => expect(isOciRepository(value)).toBe(true))

  it.each([
    '',
    'nginx:latest',
    'Nginx',
    '/nginx',
    'nginx/',
    'team//app',
    '-bad.example.com/app',
    'registry.example.com:port/app',
    'registry.example.com:123456/app',
    'app_',
    'a b',
    'nginx; rm -rf /',
    'x'.repeat(513),
  ])('refuses %s', value => expect(isOciRepository(value)).toBe(false))

  it('stays fast on an adversarial component', () => {
    const start = Date.now()
    expect(isOciRepository(`${'a-'.repeat(200)}!`)).toBe(false)
    expect(Date.now() - start).toBeLessThan(100)
  })
})

describe('isOciTag', () => {
  it.each(['latest', '1.27', '1.27-alpine', 'v2_rc1', '_x'])('accepts %s', value => expect(isOciTag(value)).toBe(true))
  it.each(['', '-x', '.x', 'a b', 'a/b', 'x'.repeat(129)])('refuses %s', value => expect(isOciTag(value)).toBe(false))
})

describe('isOciImageReference', () => {
  it.each(['nginx:latest', 'docker.io/library/alpine:3.22', 'registry.example.com:5000/team/app:1.2'])(
    'accepts %s', value => expect(isOciImageReference(value)).toBe(true))

  it.each(['nginx', 'registry.example.com:5000/team/app', 'nginx:', 'nginx:bad tag', 'NGINX:latest', 'x'.repeat(513)])(
    'refuses %s', value => expect(isOciImageReference(value)).toBe(false))
})

describe('isOciFilename', () => {
  it.each(['nginx_latest', 'app-1.2+build', 'x'])('accepts %s', value => expect(isOciFilename(value)).toBe(true))
  it.each(['', '../etc/passwd', 'a/b', '.hidden', 'a b', 'x'.repeat(201)])('refuses %s', value => expect(isOciFilename(value)).toBe(false))
})
