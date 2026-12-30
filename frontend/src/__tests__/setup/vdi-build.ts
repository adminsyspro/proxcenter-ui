import { prismaTest } from './prisma-test'

/** One version of a template, the first one of a template of its own unless `templateId` and `version` say otherwise. */
export async function makeBuild(data: Record<string, unknown> & { id: string }) {
  const { templateNote, templateName, ...build } = data
  const row = {
    templateId: data.id, version: 1, tenantId: 'default', connectionId: 'c1', sourceVmid: 100, sourceNode: 'pve1', node: 'pve1', name: data.id, stepAt: new Date(), createdBy: 'admin', ...build,
  } as any
  if (row.step === 'done' && row.finishedAt === undefined) row.finishedAt = row.stepAt
  const template = { id: row.templateId, tenantId: row.tenantId, vdcId: row.vdcId ?? null, connectionId: row.connectionId, name: (templateName as string) ?? row.name, note: (templateNote as string) ?? null, ...(row.createdAt && { createdAt: row.createdAt }) }
  await prismaTest.vdiTemplate.upsert({ where: { id: template.id }, update: {}, create: template })
  return prismaTest.vdiTemplateBuild.create({ data: row })
}
