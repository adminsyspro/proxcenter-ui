import { prisma } from '@/lib/db/prisma'

export interface ChartSource { type: 'artifacthub'; repo: string; chart: string }

export async function getReleaseSource(tenantId: string, clusterId: string, namespace: string, release: string): Promise<ChartSource | null> {
  const row = await prisma.kubernetesHelmReleaseSource.findFirst({ where: { tenantId, clusterId, namespace, release } })
  if (!row) return null
  if (row.sourceType !== 'artifacthub') return null
  return { type: 'artifacthub', repo: row.repo, chart: row.chart }
}

export async function setReleaseSource(tenantId: string, clusterId: string, namespace: string, release: string, source: ChartSource, who: string): Promise<void> {
  const data = { sourceType: source.type, repo: source.repo, chart: source.chart, updatedBy: who }
  const where = { tenantId, clusterId, namespace, release }
  const update = () => prisma.kubernetesHelmReleaseSource.updateMany({ where, data })
  if ((await update()).count > 0) return
  try {
    await prisma.kubernetesHelmReleaseSource.create({ data: { ...where, ...data } })
  } catch (e: any) {
    if (e?.code !== 'P2002') throw e
    // A row exists for this cluster/release: only retry when it is this tenant's (concurrent insert).
    if ((await update()).count > 0) return
    throw new Error('release source belongs to another tenant')
  }
}

export async function deleteReleaseSource(tenantId: string, clusterId: string, namespace: string, release: string): Promise<void> {
  await prisma.kubernetesHelmReleaseSource.deleteMany({ where: { tenantId, clusterId, namespace, release } })
}
