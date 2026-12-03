import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ getId: vi.fn(), delId: vi.fn(), delBrick: vi.fn(), remove: vi.fn(), conn: vi.fn() }))
vi.mock('./repo', () => ({ getCsiIdentity: (...a: unknown[]) => m.getId(...a), deleteCsiIdentity: (...a: unknown[]) => m.delId(...a), deleteBrick: (...a: unknown[]) => m.delBrick(...a) }))
vi.mock('./pveIdentity', async o => ({ ...(await o<typeof import('./pveIdentity')>()), removeCsiIdentity: (...a: unknown[]) => m.remove(...a) }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: (...a: unknown[]) => m.conn(...a) }))

import { finishUninstall } from './uninstall'

const identity = { connectionId: 'k', pveUser: 'pxc-csi-lab-c0ffee@pve', tokenId: 'pxc-csi-lab-c0ffee@pve!csi', secret: 's', managed: true, storages: ['a'], vmids: [1] }

beforeEach(() => {
  for (const f of Object.values(m)) f.mockReset()
  m.getId.mockResolvedValue(identity)
  m.conn.mockResolvedValue({ id: 'k' })
  m.remove.mockResolvedValue({ removed: ['user pxc-csi-lab-c0ffee@pve'], left: [], commands: [] })
})

describe('finishUninstall', () => {
  it('removes the identity ProxCenter made, then forgets it and the brick', async () => {
    expect(await finishUninstall('t', 'c', 'csi')).toEqual({ items: [], commands: [] })
    expect(m.remove).toHaveBeenCalledWith({ id: 'k' }, identity)
    expect(m.delId).toHaveBeenCalledWith('t', 'c')
    expect(m.delBrick).toHaveBeenCalledWith('t', 'c', 'csi')
  })

  it('keeps the record of an identity Proxmox would not let go, and says what is left', async () => {
    m.remove.mockResolvedValue({ removed: [], left: ['user pxc-csi-lab-c0ffee@pve'], commands: ['pveum user delete pxc-csi-lab-c0ffee@pve'] })
    expect(await finishUninstall('t', 'c', 'csi')).toEqual({ items: ['user pxc-csi-lab-c0ffee@pve'], commands: ['pveum user delete pxc-csi-lab-c0ffee@pve'] })
    expect(m.delId).not.toHaveBeenCalled()
    expect(m.delBrick).toHaveBeenCalledWith('t', 'c', 'csi')
  })

  it('leaves a token pasted by hand to its admin, with the commands', async () => {
    m.getId.mockResolvedValue({ ...identity, managed: false, pveUser: 'ops@pve', tokenId: 'ops@pve!k8s' })
    const out = await finishUninstall('t', 'c', 'csi')
    expect(m.remove).not.toHaveBeenCalled()
    expect(out.items).toEqual(['user ops@pve'])
    expect(m.delId).toHaveBeenCalledWith('t', 'c')
  })

  it('only forgets MetalLB', async () => {
    expect(await finishUninstall('t', 'c', 'metallb')).toEqual({ items: [], commands: [] })
    expect(m.getId).not.toHaveBeenCalled()
    expect(m.delBrick).toHaveBeenCalledWith('t', 'c', 'metallb')
  })
})
