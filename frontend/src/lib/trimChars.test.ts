import { describe, expect, it } from 'vitest'
import { trimChar, trimEndChar } from './trimChars'

describe('trimEndChar', () => {
  it('drops every trailing copy of the character and nothing else', () => {
    expect(trimEndChar('https://k8s.lab:6443///', '/')).toBe('https://k8s.lab:6443')
    expect(trimEndChar('shop--', '-')).toBe('shop')
    expect(trimEndChar('a-b', '-')).toBe('a-b')
    expect(trimEndChar('---', '-')).toBe('')
    expect(trimEndChar('', '/')).toBe('')
  })
})

describe('trimChar', () => {
  it('drops the character at both ends', () => {
    expect(trimChar('//backups/k8s//', '/')).toBe('backups/k8s')
    expect(trimChar('-nightly-', '-')).toBe('nightly')
    expect(trimChar('/', '/')).toBe('')
    expect(trimChar('a', '/')).toBe('a')
  })

  it('stays linear on a long run of the character', () => {
    const long = '-'.repeat(200_000) + 'x' + '-'.repeat(200_000)
    const started = Date.now()
    expect(trimChar(long, '-')).toBe('x')
    expect(Date.now() - started).toBeLessThan(500)
  })
})
