import { describe, expect, it, vi } from 'vitest'

import { cicustomValue, customFileOnNode, customFileStorage, isValidCustomFile } from './cloudInitCustomFile'

describe('isValidCustomFile (roadmap#289)', () => {
  it.each([
    'local:snippets/base.yaml',
    'nfs-snippets:snippets/edr_agent.v2.yml',
    'CephFS.1:snippets/x',
  ])('accepts %s', value => {
    expect(isValidCustomFile(value)).toBe(true)
  })

  it.each([
    ['empty', ''],
    ['no storage', ':snippets/base.yaml'],
    ['another content type', 'local:iso/base.yaml'],
    ['a sub-folder', 'local:snippets/team/base.yaml'],
    ['a parent folder', 'local:snippets/..base.yaml'],
    ['a second cicustom key', 'local:snippets/a.yaml,user=local:snippets/b.yaml'],
    ['an equals sign', 'local:snippets/a=b.yaml'],
    ['a space', 'local:snippets/a b.yaml'],
    ['a new line', 'local:snippets/a.yaml\nuser=x'],
    ['a hidden file', 'local:snippets/.base.yaml'],
    ['a storage starting with a digit', '1local:snippets/base.yaml'],
  ])('refuses %s', (_label, value) => {
    expect(isValidCustomFile(value)).toBe(false)
  })

  it('refuses a value longer than 255 characters', () => {
    expect(isValidCustomFile(`local:snippets/${'a'.repeat(250)}`)).toBe(false)
  })
})

describe('customFileStorage / cicustomValue', () => {
  it('reads the storage before the colon', () => {
    expect(customFileStorage('nfs-snip:snippets/base.yaml')).toBe('nfs-snip')
  })

  it('defaults to the vendor slot, so the generated user-data is kept', () => {
    expect(cicustomValue('local:snippets/base.yaml', undefined)).toBe('vendor=local:snippets/base.yaml')
    expect(cicustomValue('local:snippets/base.yaml', 'user')).toBe('user=local:snippets/base.yaml')
  })
})

describe('customFileOnNode', () => {
  it('lists the snippets of the storage on the target node and looks for the exact volume', async () => {
    const read = vi.fn().mockResolvedValue([{ volid: 'local:snippets/other.yaml' }, { volid: 'local:snippets/base.yaml' }])
    await expect(customFileOnNode(read, 'pve 2', 'local:snippets/base.yaml')).resolves.toBe(true)
    expect(read).toHaveBeenCalledWith('/nodes/pve%202/storage/local/content?content=snippets')
  })

  it('is false when the file is not on that node', async () => {
    const read = vi.fn().mockResolvedValue([{ volid: 'local:snippets/base.yaml.bak' }])
    await expect(customFileOnNode(read, 'pve1', 'local:snippets/base.yaml')).resolves.toBe(false)
  })

  it('is false on an empty answer', async () => {
    await expect(customFileOnNode(vi.fn().mockResolvedValue(null), 'pve1', 'local:snippets/base.yaml')).resolves.toBe(false)
  })
})
