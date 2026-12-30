import { beforeEach, describe, expect, it, vi } from 'vitest'

const { connMock, pveMock } = vi.hoisted(() => ({ connMock: vi.fn(), pveMock: vi.fn() }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: (...a: unknown[]) => connMock(...a) }))
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: (...a: unknown[]) => pveMock(...a) }))

import { checkSnippetStorage, isLocalSnippetStorage } from './snippetStorage'

beforeEach(() => {
  connMock.mockReset().mockResolvedValue({ id: 'c1' })
  pveMock.mockReset().mockResolvedValue([
    { storage: 'local', content: 'iso,vztmpl,snippets', shared: 0, enabled: 1 },
    { storage: 'nfs-shared', content: 'images,snippets', shared: 1, enabled: 1 },
    { storage: 'local-lvm', content: 'images,rootdir', shared: 0, enabled: 1 },
  ])
})

describe('isLocalSnippetStorage', () => {
  it('keeps an enabled node-local storage that takes snippets, and nothing shared', () => {
    expect(isLocalSnippetStorage({ storage: 'local', content: 'snippets,iso', shared: 0 })).toBe(true)
    expect(isLocalSnippetStorage({ storage: 'local', content: 'snippets', shared: 0, enabled: 0 })).toBe(false)
    expect(isLocalSnippetStorage({ storage: 'nfs', content: 'snippets', shared: 1 })).toBe(false)
    expect(isLocalSnippetStorage({ storage: 'lvm', content: 'images', shared: 0 })).toBe(false)
  })
})

describe('checkSnippetStorage', () => {
  it('accepts a node-local snippet storage, read from the node the cluster is deployed on', async () => {
    expect(await checkSnippetStorage('c1', 'pve1', 'local')).toBe('ok')
    expect(pveMock).toHaveBeenCalledWith({ id: 'c1' }, '/nodes/pve1/storage', {}, { slowRead: true })
  })

  it('refuses a shared storage: the join tokens would be readable from every machine that mounts it', async () => {
    expect(await checkSnippetStorage('c1', 'pve1', 'nfs-shared')).toBe('shared')
  })

  it('refuses a storage that does not exist on the node or takes no snippets', async () => {
    expect(await checkSnippetStorage('c1', 'pve1', 'nope')).toBe('missing')
    expect(await checkSnippetStorage('c1', 'pve1', 'local-lvm')).toBe('missing')
  })

  it('says when Proxmox cannot be read', async () => {
    pveMock.mockRejectedValue(new Error('down'))
    expect(await checkSnippetStorage('c1', 'pve1', 'local')).toBe('unreachable')
  })
})
