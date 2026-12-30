import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({ getId: vi.fn(), delId: vi.fn(), delBrick: vi.fn(), remove: vi.fn(), conn: vi.fn() }))
vi.mock('./repo', () => ({ getCsiIdentity: (...a: unknown[]) => m.getId(...a), deleteCsiIdentity: (...a: unknown[]) => m.delId(...a), deleteBrick: (...a: unknown[]) => m.delBrick(...a) }))
vi.mock('./pveIdentity', async o => ({ ...(await o<typeof import('./pveIdentity')>()), removeCsiIdentity: (...a: unknown[]) => m.remove(...a) }))
vi.mock('@/lib/connections/getConnection', () => ({ getConnectionById: (...a: unknown[]) => m.conn(...a) }))
const k = vi.hoisted(() => ({ hooks: vi.fn(), kinds: vi.fn(), settings: vi.fn(), discovery: vi.fn() }))
vi.mock('@/lib/k8s/policies/cluster', () => ({ removeKyvernoWebhooks: (...a: unknown[]) => k.hooks(...a), removeKyvernoKinds: (...a: unknown[]) => k.kinds(...a) }))
vi.mock('@/lib/k8s/policies/settings', () => ({ deletePolicySettings: (...a: unknown[]) => k.settings(...a) }))
vi.mock('@/lib/k8s/server/discovery', () => ({ clearDiscoveryCache: () => k.discovery() }))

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

describe('finishUninstall of Kyverno', () => {
  const input = { clusterId: 'c', credentialVersion: 1 } as any
  beforeEach(() => { for (const f of Object.values(k)) f.mockReset(); k.hooks.mockResolvedValue([]); k.kinds.mockResolvedValue([]) })

  it('removes the webhooks and the kinds left behind, forgets the rules and the brick, and reads the API groups again', async () => {
    expect(await finishUninstall('t', 'c', 'kyverno', input)).toEqual({ items: [], commands: [] })
    expect(k.hooks).toHaveBeenCalledWith(input)
    expect(k.kinds).toHaveBeenCalledWith(input)
    expect(k.settings).toHaveBeenCalledWith('t', 'c')
    expect(k.discovery).toHaveBeenCalled()
    expect(m.delBrick).toHaveBeenCalledWith('t', 'c', 'kyverno')
    expect(m.getId).not.toHaveBeenCalled()
  })

  it('says what it could not remove, with the command', async () => {
    k.hooks.mockResolvedValue(['validatingwebhookconfigurations/kyverno-x', 'mutatingwebhookconfigurations'])
    k.kinds.mockResolvedValue(['customresourcedefinitions/policies.kyverno.io'])
    expect(await finishUninstall('t', 'c', 'kyverno', input)).toEqual({
      items: ['validatingwebhookconfigurations/kyverno-x', 'mutatingwebhookconfigurations', 'customresourcedefinitions/policies.kyverno.io'],
      commands: [
        'kubectl delete validatingwebhookconfigurations/kyverno-x',
        'kubectl delete validatingwebhookconfigurations,mutatingwebhookconfigurations -l webhook.kyverno.io/managed-by=kyverno',
        'kubectl delete customresourcedefinitions/policies.kyverno.io',
      ],
    })
    expect(await finishUninstall('t', 'c', 'kyverno')).toMatchObject({ items: ['unreachable'] })
  })
})
