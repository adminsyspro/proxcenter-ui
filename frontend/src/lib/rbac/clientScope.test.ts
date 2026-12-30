import { describe, expect, it } from 'vitest'

import { grantCoversResource, hasGlobalGrant, hasGrantOn, storageResourceId } from './clientScope'

const grants = [
  { name: 'storage.upload', scope_type: 'storage', scope_target: 'c1:local' },
  { name: 'storage.content', scope_type: 'node', scope_target: 'c1:pve1' },
  { name: 'backup.job.create', scope_type: 'connection', scope_target: 'c2' },
  { name: 'vm.config', scope_type: 'global', scope_target: null },
  { name: 'vm.view', scope_type: 'pool', scope_target: 'prod' },
]

describe('hasGlobalGrant (client mirror of holdsBroadPermission, roadmap#285)', () => {
  it('is answered by a grant over the whole tenant only', () => {
    expect(hasGlobalGrant(grants, 'vm.config')).toBe(true)
    expect(hasGlobalGrant(grants, 'vm.config.media')).toBe(true)
    for (const narrow of ['storage.upload', 'storage.content', 'backup.job.create', 'vm.view', 'vdi.manage']) expect(hasGlobalGrant(grants, narrow)).toBe(false)
    expect(hasGlobalGrant([{ name: 'vdi.manage', scope_type: 'vm', scope_target: 'c1:pve1:qemu:100' }, { name: 'vdi.manage', scope_type: 'global' }], 'vdi.manage')).toBe(true)
    expect(hasGlobalGrant(null, 'vm.config')).toBe(false)
  })
})

describe('hasGrantOn (client mirror of scopeMatches, #921)', () => {
  it('a storage grant answers for the storage it names only', () => {
    expect(hasGrantOn(grants, 'storage.upload', 'storage', storageResourceId('c1', 'local'))).toBe(true)
    expect(hasGrantOn(grants, 'storage.upload', 'storage', 'c1:ISO')).toBe(false)
    expect(hasGrantOn(grants, 'storage.upload', 'storage', 'c2:local')).toBe(false)
    expect(hasGrantOn(grants, 'storage.delete', 'storage', 'c1:local')).toBe(false)
  })

  it('a connection grant covers every storage of that connection, a node grant covers none', () => {
    expect(hasGrantOn(grants, 'backup.job.create', 'storage', 'c2:pbs')).toBe(true)
    expect(hasGrantOn(grants, 'backup.job.create', 'storage', 'c1:pbs')).toBe(false)
    expect(hasGrantOn(grants, 'storage.content', 'storage', 'c1:local')).toBe(false)
    expect(hasGrantOn(grants, 'storage.content', 'node', 'c1:pve1')).toBe(true)
  })

  it('a global grant covers everything and a parent right covers its ordinary children', () => {
    expect(hasGrantOn(grants, 'vm.config', 'storage', 'c9:x')).toBe(true)
    expect(hasGrantOn(grants, 'vm.config.media', 'vm', 'c9:n:qemu:1')).toBe(true)
    expect(hasGrantOn(grants, 'vm.config.nic.mac', 'vm', 'c9:n:qemu:1')).toBe(false)
  })

  it('tag and pool grants never match a resource on the client', () => {
    expect(hasGrantOn(grants, 'vm.view', 'vm', 'c1:pve1:qemu:100')).toBe(false)
  })

  it('fails closed on missing input', () => {
    expect(hasGrantOn(null, 'storage.upload', 'storage', 'c1:local')).toBe(false)
    expect(hasGrantOn(grants, 'storage.upload', 'storage', '')).toBe(false)
    expect(grantCoversResource({ scope_type: 'storage', scope_target: null }, 'storage', 'c1:local')).toBe(false)
    expect(grantCoversResource({ scope_type: 'bogus', scope_target: 'c1' }, 'storage', 'c1:local')).toBe(false)
  })

  it('a node named like a storage does not open the storage', () => {
    expect(grantCoversResource({ scope_type: 'node', scope_target: 'c1:backup' }, 'storage', 'c1:backup')).toBe(false)
    expect(grantCoversResource({ scope_type: 'node', scope_target: 'c1:backup' }, 'node', 'c1:backup')).toBe(true)
  })

  it('a storage named like a node does not open the node', () => {
    expect(grantCoversResource({ scope_type: 'storage', scope_target: 'c1:pve1' }, 'node', 'c1:pve1')).toBe(false)
    expect(grantCoversResource({ scope_type: 'vm', scope_target: 'c1:pve1' }, 'node', 'c1:pve1')).toBe(false)
  })
})

describe('Kubernetes resources on the client, as the server matches them', () => {
  const g = (name: string, scope_type: string, scope_target: string | null) => ({ name, scope_type, scope_target }) as never
  it('opens a cluster to a global grant or a grant on it, the tenant to a global grant only', async () => {
    const { hasGrantOn } = await import('./clientScope')
    const onCluster = [g('k8s.manage', 'k8s_cluster', 'cl-a')]
    expect(hasGrantOn(onCluster, 'k8s.manage', 'k8sCluster', 'cl-a')).toBe(true)
    expect(hasGrantOn(onCluster, 'k8s.manage', 'k8sCluster', 'cl-b')).toBe(false)
    expect(hasGrantOn(onCluster, 'k8s.manage', 'k8sTenant', 'tenant')).toBe(false)
    expect(hasGrantOn([g('k8s.manage', 'global', null)], 'k8s.manage', 'k8sTenant', 'tenant')).toBe(true)
    expect(hasGrantOn([g('k8s.manage', 'connection', 'cl-a')], 'k8s.manage', 'k8sCluster', 'cl-a')).toBe(false)
  })
})
