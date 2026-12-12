import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { prisma } from '@/lib/db/prisma'
import { getReleaseSource, setReleaseSource, deleteReleaseSource } from './sourceRepo'

const src = { type: 'artifacthub' as const, repo: 'bitnami', chart: 'nginx' }
let clusterId = ''

beforeEach(async () => {
  await prisma.kubernetesHelmReleaseSource.deleteMany({})
  const c = await prisma.kubernetesCluster.create({
    data: {
      tenantId: 't1',
      name: `helm-src-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      apiServerUrl: 'https://k8s.lab:6443',
      credentialEnc: 'x',
      credentialType: 'token',
    },
  })
  clusterId = c.id
})

afterEach(async () => {
  await prisma.kubernetesCluster.deleteMany({ where: { id: clusterId } })
})

describe('helm release source repository', () => {
  it('upsert puis lecture', async () => {
    await setReleaseSource('t1', clusterId, 'web', 'front', src, 'u1')
    expect(await getReleaseSource('t1', clusterId, 'web', 'front')).toEqual(src)
  })
  it('second set remplace', async () => {
    await setReleaseSource('t1', clusterId, 'web', 'front', src, 'u1')
    await setReleaseSource('t1', clusterId, 'web', 'front', { type: 'artifacthub', repo: 'other', chart: 'haproxy' }, 'u2')
    expect(await getReleaseSource('t1', clusterId, 'web', 'front')).toEqual({ type: 'artifacthub', repo: 'other', chart: 'haproxy' })
    expect(await prisma.kubernetesHelmReleaseSource.count({ where: { clusterId } })).toBe(1)
  })
  it("lecture d'un autre tenant rend null", async () => {
    await setReleaseSource('t1', clusterId, 'web', 'front', src, 'u1')
    expect(await getReleaseSource('t2', clusterId, 'web', 'front')).toBeNull()
  })
  it("delete d'une ligne absente ne lève pas", async () => {
    await expect(deleteReleaseSource('t1', clusterId, 'web', 'nope')).resolves.toBeUndefined()
    await setReleaseSource('t1', clusterId, 'web', 'front', src, 'u1')
    await deleteReleaseSource('t2', clusterId, 'web', 'front')
    expect(await getReleaseSource('t1', clusterId, 'web', 'front')).toEqual(src)
    await deleteReleaseSource('t1', clusterId, 'web', 'front')
    expect(await getReleaseSource('t1', clusterId, 'web', 'front')).toBeNull()
  })
  it('suppression du cluster supprime la ligne', async () => {
    await setReleaseSource('t1', clusterId, 'web', 'front', src, 'u1')
    await prisma.kubernetesCluster.delete({ where: { id: clusterId } })
    expect(await prisma.kubernetesHelmReleaseSource.count({ where: { clusterId } })).toBe(0)
  })
  it("une ligne d'un type de source inconnu rend null", async () => {
    await prisma.kubernetesHelmReleaseSource.create({ data: { tenantId: 't1', clusterId, namespace: 'web', release: 'x', sourceType: 'other', repo: 'r', chart: 'c', updatedBy: 'u' } })
    expect(await getReleaseSource('t1', clusterId, 'web', 'x')).toBeNull()
  })
  it("un set d'un autre tenant ne modifie pas la ligne existante", async () => {
    await setReleaseSource('t1', clusterId, 'web', 'front', src, 'u1')
    await expect(setReleaseSource('t2', clusterId, 'web', 'front', { type: 'artifacthub', repo: 'evil', chart: 'x' }, 'u2')).rejects.toThrow()
    const row = await prisma.kubernetesHelmReleaseSource.findFirst({ where: { clusterId, namespace: 'web', release: 'front' } })
    expect(row).toMatchObject({ tenantId: 't1', repo: 'bitnami', chart: 'nginx', updatedBy: 'u1' })
  })
})
