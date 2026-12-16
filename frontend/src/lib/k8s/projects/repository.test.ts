import { beforeEach, describe, expect, it, vi } from 'vitest'

const m = vi.hoisted(() => ({
  prisma: {
    kubernetesProject: { findMany: vi.fn(), findFirst: vi.fn(), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
    kubernetesProjectNamespace: { findUnique: vi.fn(), create: vi.fn(), deleteMany: vi.fn() },
    rbacUserRole: { groupBy: vi.fn(), deleteMany: vi.fn() },
    rbacUserPermission: { deleteMany: vi.fn() },
    $transaction: vi.fn(),
  } as any,
}))
vi.mock('@/lib/db/prisma', () => ({ prisma: m.prisma }))

import {
  addProjectNamespace, createProject, deleteClusterAssignments, deleteProject, forgetNamespace, getProject, listProjects,
  listTenantProjects, projectNetworkOfNamespace, projectOfNamespace, quotaOfProject, removeProjectNamespace, updateProject,
} from './repository'

const row = {
  id: 'p1', name: 'web', description: null, quotaCpu: '4', quotaMemory: '8Gi', quotaPods: 50, networkIsolation: false,
  createdAt: new Date('2026-12-09T10:00:00Z'), namespaces: [{ namespace: 'web-dev' }, { namespace: 'web-prod' }],
}
const unique = Object.assign(new Error('unique'), { code: 'P2002' })

beforeEach(() => {
  vi.clearAllMocks()
  m.prisma.$transaction.mockImplementation(async (ops: unknown[]) => ops)
})

describe('projects in the database', () => {
  it('lists a cluster\'s, all with member counts or only some', async () => {
    m.prisma.kubernetesProject.findMany.mockResolvedValue([row])
    m.prisma.rbacUserRole.groupBy.mockResolvedValue([{ scopeTarget: 'p1', _count: { _all: 3 } }])
    const [p] = await listProjects('t1', 'c1', { withMembers: true })
    expect(p).toEqual({
      id: 'p1', name: 'web', description: null, quota: { cpu: '4', memory: '8Gi', pods: 50 }, networkIsolation: false,
      namespaces: ['web-dev', 'web-prod'], members: 3, createdAt: '2026-12-09T10:00:00.000Z',
    })
    expect(m.prisma.rbacUserRole.groupBy).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: 't1', scopeType: 'k8s_project', scopeTarget: { in: ['p1'] } } }))
    await listProjects('t1', 'c1', { only: ['p1'] })
    expect(m.prisma.kubernetesProject.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { tenantId: 't1', clusterId: 'c1', id: { in: ['p1'] } } }))
    m.prisma.kubernetesProject.findMany.mockResolvedValue([])
    expect(await listProjects('t1', 'c1', { withMembers: true })).toEqual([])
  })

  it('reads one, and the project of a namespace', async () => {
    m.prisma.kubernetesProject.findFirst.mockResolvedValue(row)
    expect((await getProject('t1', 'c1', 'p1'))?.members).toBeNull()
    m.prisma.kubernetesProject.findFirst.mockResolvedValue(null)
    expect(await getProject('t1', 'c1', 'p9')).toBeNull()
    m.prisma.kubernetesProjectNamespace.findUnique.mockResolvedValue({ project: { id: 'p1', name: 'web' } })
    expect(await projectOfNamespace('c1', 'web-prod')).toEqual({ id: 'p1', name: 'web' })
    m.prisma.kubernetesProjectNamespace.findUnique.mockResolvedValue(null)
    expect(await projectOfNamespace('c1', 'other')).toBeNull()
    m.prisma.kubernetesProjectNamespace.findUnique.mockResolvedValue({ project: { id: 'p1', name: 'web', networkIsolation: true, namespaces: [{ namespace: 'web-dev' }, { namespace: 'web-prod' }] } })
    expect(await projectNetworkOfNamespace('c1', 'web-prod')).toEqual({ id: 'p1', name: 'web', networkIsolation: true, namespaces: ['web-dev', 'web-prod'] })
    m.prisma.kubernetesProjectNamespace.findUnique.mockResolvedValue(null)
    expect(await projectNetworkOfNamespace('c1', 'other')).toBeNull()
  })

  it('creates and changes one, a taken name being a conflict', async () => {
    m.prisma.kubernetesProject.create.mockResolvedValue(row)
    expect((await createProject('t1', 'c1', { name: 'web', description: null, quota: null }, 'u1')).ok).toBe(true)
    expect(m.prisma.kubernetesProject.create).toHaveBeenCalledWith(expect.objectContaining({
      // A new project is isolated on the network unless told otherwise.
      data: { tenantId: 't1', clusterId: 'c1', name: 'web', description: null, quotaCpu: null, quotaMemory: null, quotaPods: null, networkIsolation: true, createdBy: 'u1' },
    }))
    m.prisma.kubernetesProject.create.mockRejectedValue(unique)
    expect(await createProject('t1', 'c1', { name: 'web', description: null, quota: null }, null)).toEqual({ ok: false, error: 'conflict' })
    await createProject('t1', 'c1', { name: 'open', description: null, quota: null, networkIsolation: false }, null).catch(() => null)
    expect(m.prisma.kubernetesProject.create).toHaveBeenLastCalledWith(expect.objectContaining({ data: expect.objectContaining({ networkIsolation: false }) }))
    m.prisma.kubernetesProject.findFirst.mockResolvedValue({ name: 'web', networkIsolation: false })
    m.prisma.kubernetesProject.update.mockResolvedValue({ ...row, name: 'shop' })
    const r = await updateProject('t1', 'c1', 'p1', { name: 'shop', description: 'x', quota: null })
    expect(r).toMatchObject({ ok: true, renamedFrom: 'web', isolationChanged: false })
    // The isolation kept as it is unless given.
    expect(m.prisma.kubernetesProject.update.mock.calls[0][0].data.networkIsolation).toBeUndefined()
    m.prisma.kubernetesProject.update.mockResolvedValue({ ...row, networkIsolation: true })
    expect(await updateProject('t1', 'c1', 'p1', { name: 'web', description: null, quota: null, networkIsolation: true })).toMatchObject({ ok: true, renamedFrom: null, isolationChanged: true })
    expect(m.prisma.kubernetesProject.update.mock.calls[1][0].data.networkIsolation).toBe(true)
    m.prisma.kubernetesProject.update.mockRejectedValue(unique)
    expect(await updateProject('t1', 'c1', 'p1', { name: 'other', description: null, quota: null })).toEqual({ ok: false, error: 'conflict' })
    m.prisma.kubernetesProject.findFirst.mockResolvedValue(null)
    expect(await updateProject('t1', 'c1', 'p9', { name: 'x', description: null, quota: null })).toEqual({ ok: false, error: 'not_found' })
  })

  it('deletes one with its members\' assignments', async () => {
    m.prisma.kubernetesProject.findFirst.mockResolvedValue(row)
    expect(await deleteProject('t1', 'c1', 'p1')).toEqual({ namespaces: ['web-dev', 'web-prod'], name: 'web', networkIsolation: false })
    const scoped = { where: { tenantId: 't1', scopeType: 'k8s_project', scopeTarget: 'p1' } }
    expect(m.prisma.rbacUserRole.deleteMany).toHaveBeenCalledWith(scoped)
    expect(m.prisma.rbacUserPermission.deleteMany).toHaveBeenCalledWith(scoped)
    expect(m.prisma.kubernetesProject.delete).toHaveBeenCalledWith({ where: { id: 'p1' } })
    m.prisma.kubernetesProject.findFirst.mockResolvedValue(null)
    expect(await deleteProject('t1', 'c1', 'p9')).toBeNull()
  })

  it('puts a namespace in one project at most', async () => {
    m.prisma.kubernetesProjectNamespace.findUnique.mockResolvedValue(null)
    expect(await addProjectNamespace('p1', 'c1', 'web-dev')).toEqual({ ok: true })
    m.prisma.kubernetesProjectNamespace.findUnique.mockResolvedValue({ projectId: 'p1' })
    expect(await addProjectNamespace('p1', 'c1', 'web-dev')).toEqual({ ok: true })
    m.prisma.kubernetesProjectNamespace.findUnique.mockResolvedValue({ projectId: 'p2' })
    expect(await addProjectNamespace('p1', 'c1', 'web-dev')).toEqual({ ok: false, error: 'conflict' })
    m.prisma.kubernetesProjectNamespace.findUnique.mockResolvedValue(null)
    m.prisma.kubernetesProjectNamespace.create.mockRejectedValue(unique)
    expect(await addProjectNamespace('p1', 'c1', 'web-dev')).toEqual({ ok: false, error: 'conflict' })
    m.prisma.kubernetesProjectNamespace.deleteMany.mockResolvedValue({ count: 1 })
    expect(await removeProjectNamespace('p1', 'c1', 'web-dev')).toBe(true)
    m.prisma.kubernetesProjectNamespace.deleteMany.mockResolvedValue({ count: 0 })
    expect(await removeProjectNamespace('p1', 'c1', 'web-dev')).toBe(false)
    await forgetNamespace('c1', 'web-dev')
    expect(m.prisma.kubernetesProjectNamespace.deleteMany).toHaveBeenLastCalledWith({ where: { clusterId: 'c1', namespace: 'web-dev' } })
  })

  it('removes the assignments naming a cluster or its projects', async () => {
    m.prisma.kubernetesProject.findMany.mockResolvedValue([{ id: 'p1' }])
    await deleteClusterAssignments('t1', 'c1')
    expect(m.prisma.rbacUserRole.deleteMany).toHaveBeenCalledWith({ where: { tenantId: 't1', OR: [
      { scopeType: 'k8s_cluster', scopeTarget: 'c1' }, { scopeType: 'k8s_project', scopeTarget: { in: ['p1'] } },
    ] } })
    m.prisma.kubernetesProject.findMany.mockResolvedValue([])
    await deleteClusterAssignments('t1', 'c2')
    expect(m.prisma.rbacUserPermission.deleteMany).toHaveBeenLastCalledWith({ where: { tenantId: 't1', OR: [{ scopeType: 'k8s_cluster', scopeTarget: 'c2' }] } })
  })

  it('lists the tenant\'s with their cluster, and reads a quota', async () => {
    m.prisma.kubernetesProject.findMany.mockResolvedValue([{ id: 'p1', name: 'web', clusterId: 'c1', cluster: { name: 'prod' }, _count: { namespaces: 2 } }])
    expect(await listTenantProjects('t1')).toEqual([{ id: 'p1', name: 'web', clusterId: 'c1', clusterName: 'prod', namespaces: 2 }])
    expect(quotaOfProject({ quotaCpu: null, quotaMemory: null, quotaPods: null })).toBeNull()
    expect(quotaOfProject({ quotaCpu: null, quotaMemory: '1Gi', quotaPods: null })).toEqual({ cpu: null, memory: '1Gi', pods: null })
  })
})
