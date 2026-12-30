import { describe, it, expect } from 'vitest'
import { parseContainerPath, parsePodTarget, parseShell } from './target'

describe('parsePodTarget', () => {
  it('accepts Kubernetes names and refuses the rest', () => {
    expect(parsePodTarget({ namespace: 'web', pod: 'shop-7d9f.x', container: 'app' })).toEqual({ namespace: 'web', pod: 'shop-7d9f.x', container: 'app' })
    for (const bad of [
      { namespace: 'Web', pod: 'p', container: 'c' }, { namespace: 'w', pod: '-p', container: 'c' }, { namespace: 'w', pod: 'p', container: 'c.d' },
      { namespace: 'w', pod: 'p' }, { namespace: 'a'.repeat(64), pod: 'p', container: 'c' }, { namespace: 'w', pod: 'p;rm', container: 'c' },
    ]) expect(parsePodTarget(bad)).toBeNull()
  })
})

describe('parseShell', () => {
  it('defaults to sh and allows the known shells only', () => {
    expect(parseShell(undefined)).toBe('sh')
    expect(parseShell('')).toBe('sh')
    expect(parseShell('bash')).toBe('bash')
    expect(parseShell('python')).toBeNull()
    expect(parseShell('sh -c id')).toBeNull()
  })
})

describe('parseContainerPath', () => {
  it('normalises an absolute path, never above the root', () => {
    expect(parseContainerPath('/')).toBe('/')
    expect(parseContainerPath('/etc//nginx/./conf.d/')).toBe('/etc/nginx/conf.d')
    expect(parseContainerPath('/etc/../../root')).toBe('/root')
    expect(parseContainerPath('etc')).toBeNull()
    expect(parseContainerPath('/a\0b')).toBeNull()
    expect(parseContainerPath(42)).toBeNull()
    expect(parseContainerPath(`/${'a'.repeat(5000)}`)).toBeNull()
  })
})
