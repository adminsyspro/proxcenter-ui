import { beforeEach, describe, expect, it, vi } from 'vitest'

// A small Proxmox: roles, users, tokens and ACL entries, and a switch to refuse a step.
const pve = vi.hoisted(() => {
  const state = {
    roles: new Map<string, string>(),
    users: new Set<string>(),
    tokens: new Map<string, string>(),
    acl: [] as { path: string; roleid: string; ugid: string; type: string }[],
    refuse: null as null | RegExp,
    seq: 0,
    calls: [] as string[],
  }
  class PveApplicationError extends Error {
    constructor(message: string, readonly statusCode: number) { super(message) }
  }
  async function pveFetch(_c: unknown, path: string, init: { method?: string; body?: URLSearchParams } = {}): Promise<any> {
    const method = init.method ?? 'GET'
    const b = init.body ?? new URLSearchParams()
    state.calls.push(`${method} ${path}`)
    if (state.refuse?.test(`${method} ${path}`)) throw new PveApplicationError(`PVE 403 ${path}: Permission check failed`, 403)
    if (method === 'GET' && path === '/access/roles') return [...state.roles.keys()].map(roleid => ({ roleid, privs: state.roles.get(roleid) }))
    if (method === 'POST' && path === '/access/roles') { state.roles.set(b.get('roleid')!, b.get('privs')!); return null }
    if (method === 'PUT' && path.startsWith('/access/roles/')) { state.roles.set(decodeURIComponent(path.split('/')[3]), b.get('privs')!); return null }
    if (method === 'DELETE' && path.startsWith('/access/roles/')) { state.roles.delete(decodeURIComponent(path.split('/')[3])); return null }
    if (method === 'GET' && path === '/access/users') return [...state.users].map(userid => ({ userid }))
    if (method === 'POST' && path === '/access/users') { state.users.add(b.get('userid')!); return null }
    if (method === 'DELETE' && path.startsWith('/access/users/')) {
      const u = decodeURIComponent(path.split('/')[3])
      state.users.delete(u)
      for (const k of [...state.tokens.keys()]) if (k.startsWith(`${u}!`)) state.tokens.delete(k)
      // As the lab showed (03/12): the user's own ACL entries go, its token's stay behind.
      state.acl = state.acl.filter(a => a.ugid !== u)
      return null
    }
    const tok = /^\/access\/users\/([^/]+)\/token\/([^/]+)$/.exec(path)
    if (tok && method === 'POST') {
      const id = `${decodeURIComponent(tok[1])}!${tok[2]}`
      // Proxmox answers a plain die: HTTP 500 with the message.
      if (state.tokens.has(id)) throw new PveApplicationError(`PVE 500 ${path}: Token already exists.`, 500)
      state.tokens.set(id, `secret-${++state.seq}`)
      return { 'full-tokenid': id, value: state.tokens.get(id) }
    }
    if (tok && method === 'DELETE') { state.tokens.delete(`${decodeURIComponent(tok[1])}!${tok[2]}`); return null }
    if (method === 'GET' && path === '/access/acl') return state.acl
    if (method === 'PUT' && path === '/access/acl') {
      const p = b.get('path')!
      const del = b.get('delete') === '1'
      for (const [kind, ids] of [['user', b.get('users')], ['token', b.get('tokens')]] as const) {
        for (const ugid of (ids ?? '').split(',').filter(Boolean)) {
          state.acl = state.acl.filter(a => !(a.path === p && a.ugid === ugid && a.roleid === b.get('roles')))
          if (!del) state.acl.push({ path: p, roleid: b.get('roles')!, ugid, type: kind })
        }
      }
      return null
    }
    throw new Error(`unexpected ${method} ${path}`)
  }
  return { state, pveFetch, PveApplicationError }
})
vi.mock('@/lib/proxmox/client', () => ({ pveFetch: pve.pveFetch, PveApplicationError: pve.PveApplicationError }))

import { csiIdentityCommands, ensureCsiIdentity, removeCsiIdentity, syncCsiAcl } from './pveIdentity'

const conn = { id: 'k', name: 'PVE-PROD', baseUrl: 'https://10.42.0.101:8006', apiToken: 't', insecureDev: false, behindProxy: false }
const aclOf = () => pve.state.acl.map(a => `${a.path} ${a.type} ${a.ugid}`).sort()

beforeEach(() => {
  pve.state.roles.clear(); pve.state.users.clear(); pve.state.tokens.clear(); pve.state.acl = []; pve.state.refuse = null; pve.state.calls = []; pve.state.seq = 0
})

describe('ensureCsiIdentity', () => {
  it('creates the role, the user, a separated token and ACLs on the storages and the node VMs only', async () => {
    const r = await ensureCsiIdentity(conn, { clusterName: 'lab', clusterId: 'cmwc0ffee', storages: ['ZFS-Pool'], vmids: [101, 102], existing: null })
    if (!r.ok) throw new Error(JSON.stringify(r))
    expect(r.identity).toMatchObject({ pveUser: 'pxc-csi-lab-c0ffee@pve', tokenId: 'pxc-csi-lab-c0ffee@pve!csi', secret: 'secret-1', managed: true, storages: ['ZFS-Pool'], vmids: [101, 102] })
    expect(pve.state.roles.get('PxcCsi')).toBe('Datastore.Allocate,Datastore.AllocateSpace,Datastore.Audit,VM.Audit,VM.Config.Disk')
    expect(aclOf()).toEqual([
      '/storage/ZFS-Pool token pxc-csi-lab-c0ffee@pve!csi', '/storage/ZFS-Pool user pxc-csi-lab-c0ffee@pve',
      '/vms/101 token pxc-csi-lab-c0ffee@pve!csi', '/vms/101 user pxc-csi-lab-c0ffee@pve',
      '/vms/102 token pxc-csi-lab-c0ffee@pve!csi', '/vms/102 user pxc-csi-lab-c0ffee@pve',
    ])
  })

  it('reuses what exists on a second install: one user, the stored token, no duplicate ACL', async () => {
    const first = await ensureCsiIdentity(conn, { clusterName: 'lab', clusterId: 'cmwc0ffee', storages: ['ZFS-Pool'], vmids: [101], existing: null })
    if (!first.ok) throw new Error('first')
    const again = await ensureCsiIdentity(conn, { clusterName: 'lab', clusterId: 'cmwc0ffee', storages: ['ZFS-Pool'], vmids: [101], existing: first.identity })
    if (!again.ok) throw new Error('again')
    expect(again.identity.secret).toBe('secret-1')
    expect(pve.state.tokens.size).toBe(1)
    expect(pve.state.acl).toHaveLength(4)
    expect(pve.state.calls.filter(c => c === 'POST /access/users')).toHaveLength(1)
  })

  it('gives the exact commands of the steps still missing when the connection account may not create users', async () => {
    pve.state.refuse = /^POST \/access\/users$/
    const r = await ensureCsiIdentity(conn, { clusterName: 'lab', clusterId: 'cmwc0ffee', storages: ['ZFS-Pool'], vmids: [101], existing: null })
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.missing).toEqual(['User.Modify'])
    expect(r.partial).toEqual(['role PxcCsi'])
    // The role was made before the refusal: only the steps still missing come back.
    expect(r.commands).toEqual([
      'pveum user add pxc-csi-lab-c0ffee@pve --comment "ProxCenter CSI driver"',
      'pveum user token add pxc-csi-lab-c0ffee@pve csi --privsep 1',
      'pveum acl modify /storage/ZFS-Pool --roles PxcCsi --users pxc-csi-lab-c0ffee@pve --tokens \'pxc-csi-lab-c0ffee@pve!csi\'',
      'pveum acl modify /vms/101 --roles PxcCsi --users pxc-csi-lab-c0ffee@pve --tokens \'pxc-csi-lab-c0ffee@pve!csi\'',
    ])
  })

  it('says what it created when an ACL is refused halfway, and a retry finishes', async () => {
    pve.state.refuse = /^PUT \/access\/acl$/
    const r = await ensureCsiIdentity(conn, { clusterName: 'lab', clusterId: 'cmwc0ffee', storages: ['ZFS-Pool'], vmids: [101], existing: null })
    if (r.ok) throw new Error('should fail')
    expect(r.missing).toEqual(['Permissions.Modify'])
    expect(r.partial).toEqual(['role PxcCsi', 'user pxc-csi-lab-c0ffee@pve', 'token pxc-csi-lab-c0ffee@pve!csi'])
    expect(r.identity?.secret).toBe('secret-1')
    pve.state.refuse = null
    const retry = await ensureCsiIdentity(conn, { clusterName: 'lab', clusterId: 'cmwc0ffee', storages: ['ZFS-Pool'], vmids: [101], existing: r.identity! })
    expect(retry.ok).toBe(true)
    expect(pve.state.tokens.size).toBe(1)
  })

  it('makes a new token only when the stored secret is lost', async () => {
    const first = await ensureCsiIdentity(conn, { clusterName: 'lab', clusterId: 'cmwc0ffee', storages: ['s'], vmids: [1], existing: null })
    if (!first.ok) throw new Error('first')
    const { secret: _drop, ...noSecret } = first.identity
    const again = await ensureCsiIdentity(conn, { clusterName: 'lab', clusterId: 'cmwc0ffee', storages: ['s'], vmids: [1], existing: noSecret })
    if (!again.ok) throw new Error('again')
    expect(again.identity.secret).toBe('secret-2')
    expect(pve.state.tokens.size).toBe(1)
  })
})

describe('ensureCsiIdentity, what it never does', () => {
  it('never takes over the user of a token pasted by hand: it makes its own', async () => {
    pve.state.users.add('ops@pve')
    const pasted = { connectionId: 'k', pveUser: 'ops@pve', tokenId: 'ops@pve!k8s', secret: 'mine', managed: false, storages: ['ZFS-Pool'], vmids: [101] }
    const r = await ensureCsiIdentity(conn, { clusterName: 'lab', clusterId: 'cmwc0ffee', storages: ['ZFS-Pool'], vmids: [101], existing: pasted })
    if (!r.ok) throw new Error(JSON.stringify(r))
    expect(r.identity.pveUser).toBe('pxc-csi-lab-c0ffee@pve')
    expect(r.identity.secret).not.toBe('mine')
    expect(aclOf().some(a => a.includes('ops@pve'))).toBe(false)
  })

  it('names the user after the cluster too: two clusters of the same name never share it', async () => {
    const a = await ensureCsiIdentity(conn, { clusterName: 'Prod_A', clusterId: 'cmw000001', storages: ['s'], vmids: [1], existing: null })
    const b = await ensureCsiIdentity(conn, { clusterName: 'prod-a', clusterId: 'cmw000002', storages: ['s'], vmids: [2], existing: null })
    if (!a.ok || !b.ok) throw new Error('ensure')
    expect(a.identity.pveUser).not.toBe(b.identity.pveUser)
    expect(a.identity.secret).toBe('secret-1')
    expect(pve.state.tokens.size).toBe(2)
  })

  it('revokes what a reinstall no longer covers, for the user and its token', async () => {
    const first = await ensureCsiIdentity(conn, { clusterName: 'lab', clusterId: 'cmwc0ffee', storages: ['a'], vmids: [1, 2], existing: null })
    if (!first.ok) throw new Error('first')
    const again = await ensureCsiIdentity(conn, { clusterName: 'lab', clusterId: 'cmwc0ffee', storages: ['b'], vmids: [2], existing: first.identity })
    if (!again.ok) throw new Error('again')
    expect(aclOf()).toEqual([
      '/storage/b token pxc-csi-lab-c0ffee@pve!csi', '/storage/b user pxc-csi-lab-c0ffee@pve',
      '/vms/2 token pxc-csi-lab-c0ffee@pve!csi', '/vms/2 user pxc-csi-lab-c0ffee@pve',
    ])
  })

})

describe('syncCsiAcl and removeCsiIdentity', () => {
  it('follows the node VMs and storages: adds what is new, removes what is gone', async () => {
    const r = await ensureCsiIdentity(conn, { clusterName: 'lab', clusterId: 'cmwc0ffee', storages: ['a'], vmids: [101, 102], existing: null })
    if (!r.ok) throw new Error('ensure')
    const s = await syncCsiAcl(conn, r.identity, { storages: ['a', 'b'], vmids: [102, 103] })
    expect(s).toMatchObject({ ok: true, added: ['/storage/b', '/vms/103'], removed: ['/vms/101'] })
    expect(s.identity).toMatchObject({ storages: ['a', 'b'], vmids: [102, 103] })
    expect(aclOf().filter(a => a.includes(' user '))).toEqual(['/storage/a user pxc-csi-lab-c0ffee@pve', '/storage/b user pxc-csi-lab-c0ffee@pve', '/vms/102 user pxc-csi-lab-c0ffee@pve', '/vms/103 user pxc-csi-lab-c0ffee@pve'])
  })

  it('removes the user (its token and ACLs go with it) and the role when no one else uses it', async () => {
    const r = await ensureCsiIdentity(conn, { clusterName: 'lab', clusterId: 'cmwc0ffee', storages: ['a'], vmids: [1], existing: null })
    if (!r.ok) throw new Error('ensure')
    pve.state.acl.push({ path: '/storage/x', roleid: 'PxcCsi', ugid: 'pxc-csi-other@pve', type: 'user' })
    const out = await removeCsiIdentity(conn, r.identity)
    expect(out).toEqual({ removed: ['user pxc-csi-lab-c0ffee@pve'], left: [], commands: [] })
    // Nothing of the identity stays in the ACL, its token's entries included.
    expect(aclOf().filter(x => x.includes('pxc-csi-lab-c0ffee@pve'))).toEqual([])
    expect(pve.state.roles.has('PxcCsi')).toBe(true)
    pve.state.acl = []
    const r2 = await ensureCsiIdentity(conn, { clusterName: 'lab2', clusterId: 'cmwbeef02', storages: ['a'], vmids: [1], existing: null })
    if (!r2.ok) throw new Error('ensure 2')
    expect((await removeCsiIdentity(conn, r2.identity)).removed).toEqual(['user pxc-csi-lab2-beef02@pve', 'role PxcCsi'])
  })

  it('never removes a user it did not make', async () => {
    pve.state.users.add('ops@pve')
    const out = await removeCsiIdentity(conn, { pveUser: 'ops@pve', tokenId: 'ops@pve!k8s', storages: ['a'], vmids: [1] })
    expect(pve.state.users.has('ops@pve')).toBe(true)
    expect(pve.state.calls.some(c => c.startsWith('DELETE /access/users/'))).toBe(false)
    expect(out.left).toEqual(['user ops@pve'])
  })

  it('says when the token ACLs could not be removed, with their commands', async () => {
    const r = await ensureCsiIdentity(conn, { clusterName: 'lab', clusterId: 'cmwc0ffee', storages: ['a'], vmids: [1], existing: null })
    if (!r.ok) throw new Error('ensure')
    pve.state.refuse = /^PUT \/access\/acl$/
    const out = await removeCsiIdentity(conn, r.identity)
    expect(out.left).toContain('acl pxc-csi-lab-c0ffee@pve!csi')
    expect(out.commands).toContain("pveum acl delete /storage/a --roles PxcCsi --users pxc-csi-lab-c0ffee@pve --tokens 'pxc-csi-lab-c0ffee@pve!csi'")
  })

  it('lists what is left, with the commands, when removal is refused', async () => {
    const r = await ensureCsiIdentity(conn, { clusterName: 'lab', clusterId: 'cmwc0ffee', storages: ['a'], vmids: [1], existing: null })
    if (!r.ok) throw new Error('ensure')
    pve.state.refuse = /^DELETE \/access\/users\//
    const out = await removeCsiIdentity(conn, r.identity)
    expect(out.left).toEqual(['user pxc-csi-lab-c0ffee@pve'])
    expect(out.commands).toEqual(['pveum user delete pxc-csi-lab-c0ffee@pve'])
  })

  it('never writes a cluster name into a command: a name is free text, and the admin pastes these as root', async () => {
    pve.state.refuse = /^POST \/access\/users$/
    const r = await ensureCsiIdentity(conn, { clusterName: 'lab $(touch /tmp/x) `id`', clusterId: 'cmwc0ffee', storages: ['ZFS-Pool'], vmids: [101], existing: null })
    expect(r.ok).toBe(false)
    if (r.ok) return
    for (const c of r.commands) expect(c).not.toMatch(/[$`;|&<>]/)
  })

  it('writes no command for an identity that is not made of Proxmox identifiers', () => {
    const ok = { pveUser: 'u@pve', tokenId: 'u@pve!csi', storages: ['s'], vmids: [7] }
    for (const bad of [
      { ...ok, pveUser: 'u;id@pve' }, { ...ok, tokenId: "u';id;'@pve!csi" }, { ...ok, tokenId: 'u$(id)@pve!csi' },
      { ...ok, storages: ['s', 'a b'] }, { ...ok, vmids: [7, Number.NaN] }, { ...ok, tokenId: 'other@pve!csi; id' },
    ]) {
      expect(csiIdentityCommands(bad, 'acl'), JSON.stringify(bad)).toEqual([])
      expect(csiIdentityCommands(bad, 'remove'), JSON.stringify(bad)).toEqual([])
    }
  })

  it('writes the commands for an identity managed by hand', () => {
    expect(csiIdentityCommands({ pveUser: 'u@pve', tokenId: 'u@pve!csi', storages: ['s'], vmids: [7] }, 'acl')).toEqual([
      'pveum acl modify /storage/s --roles PxcCsi --users u@pve --tokens \'u@pve!csi\'',
      'pveum acl modify /vms/7 --roles PxcCsi --users u@pve --tokens \'u@pve!csi\'',
    ])
    expect(csiIdentityCommands({ pveUser: 'u@pve', tokenId: 'u@pve!csi', storages: ['s'], vmids: [7] }, 'remove')).toEqual([
      "pveum acl delete /storage/s --roles PxcCsi --users u@pve --tokens 'u@pve!csi'",
      "pveum acl delete /vms/7 --roles PxcCsi --users u@pve --tokens 'u@pve!csi'",
      'pveum user delete u@pve',
    ])
  })
})
