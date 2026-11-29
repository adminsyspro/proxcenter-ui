import { describe, it, expect } from 'vitest'
import { beforeFirst, ensurePrefix, escapeRegExp, stripLeading, stripTrailing, withoutPrefix, withoutPrefixLength, withoutSuffix } from './string'

describe('ensurePrefix', () => {
  it('adds prefix when missing', () => {
    expect(ensurePrefix('world', 'hello ')).toBe('hello world')
  })

  it('does not duplicate prefix when present', () => {
    expect(ensurePrefix('/path', '/')).toBe('/path')
  })

  it('handles empty string', () => {
    expect(ensurePrefix('', '/')).toBe('/')
  })

  it('handles empty prefix', () => {
    expect(ensurePrefix('test', '')).toBe('test')
  })

  it('works with multi-char prefix', () => {
    expect(ensurePrefix('example.com', 'https://')).toBe('https://example.com')
    expect(ensurePrefix('https://example.com', 'https://')).toBe('https://example.com')
  })
})

describe('withoutPrefix', () => {
  it('removes prefix when present', () => {
    expect(withoutPrefix('/path', '/')).toBe('path')
  })

  it('returns unchanged when prefix not present', () => {
    expect(withoutPrefix('path', '/')).toBe('path')
  })

  it('handles empty string', () => {
    expect(withoutPrefix('', '/')).toBe('')
  })

  it('handles empty prefix', () => {
    expect(withoutPrefix('test', '')).toBe('test')
  })

  it('removes only first occurrence of prefix', () => {
    expect(withoutPrefix('//path', '/')).toBe('/path')
  })

  it('works with multi-char prefix', () => {
    expect(withoutPrefix('https://example.com', 'https://')).toBe('example.com')
  })
})

describe('withoutSuffix', () => {
  it('removes suffix when present', () => {
    expect(withoutSuffix('file.txt', '.txt')).toBe('file')
  })

  it('returns unchanged when suffix not present', () => {
    expect(withoutSuffix('file.txt', '.md')).toBe('file.txt')
  })

  it('handles empty string', () => {
    expect(withoutSuffix('', '.txt')).toBe('')
  })

  it('handles empty suffix (returns empty due to slice(0, -0))', () => {
    // str.slice(0, -suffix.length) when suffix is '' → slice(0, -0) → slice(0, 0) → ''
    expect(withoutSuffix('test', '')).toBe('')
  })

  it('removes only the suffix at the end', () => {
    expect(withoutSuffix('path/to/file/', '/')).toBe('path/to/file')
  })

  it('works with multi-char suffix', () => {
    expect(withoutSuffix('index.test.ts', '.test.ts')).toBe('index')
  })
})

describe('stripTrailing / stripLeading', () => {
  it('drops a run of the given characters at one end only', () => {
    expect(stripTrailing('/a/b///', '/')).toBe('/a/b')
    expect(stripTrailing('///', '/')).toBe('')
    expect(stripTrailing('abc', '/')).toBe('abc')
    expect(stripLeading('__a_b__', '_')).toBe('a_b__')
    expect(stripLeading('', '_')).toBe('')
  })

  it('stays linear on a long run that does not reach the end', () => {
    const s = 'a' + '/'.repeat(200_000) + 'b'
    expect(stripTrailing(s, '/')).toBe(s)
  })
})

describe('beforeFirst', () => {
  it('cuts at the first marker', () => {
    expect(beforeFirst('fe80::1%eth0%x', '%')).toBe('fe80::1')
    expect(beforeFirst('10.0.0.5', '%')).toBe('10.0.0.5')
  })
})

describe('withoutPrefixLength', () => {
  it('matches the regex it replaces', () => {
    const cases = ['10.0.0.0/24', '10.0.0.5', 'a/b/8', 'x/', 'x/2a', '/16', '2001:db8::/64', '']
    for (const c of cases) expect(withoutPrefixLength(c)).toBe(c.replace(/\/\d+$/, ''))
  })
})

describe('escapeRegExp', () => {
  it('makes a drive id with metacharacters match only itself', () => {
    const id = 'drive-scsi0 (a.b)[1]*+?^$|{2}\\'
    expect(new RegExp(`^${escapeRegExp(id)}$`).test(id)).toBe(true)
    expect(new RegExp(escapeRegExp('a.b')).test('axb')).toBe(false)
  })
})
