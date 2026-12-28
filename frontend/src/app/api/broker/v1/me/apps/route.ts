// GET /broker/v1/me/apps (roadmap#285): the published applications the portal user may
// open, by name. Neither the path nor the arguments of a program, nor its alias, are in
// it: its file name and its identity tell a portal which window belongs to it.
import { prisma } from '@/lib/db/prisma'
import { entitledApps, holds } from '@/lib/vdi/apps'
import { isUserGranted, requireBrokerCall } from '@/lib/vdi/broker/guard'
import { brokerData, brokerError } from '@/lib/vdi/broker/http'

export const runtime = 'nodejs'

/** A portal refuses an answer over 1 MiB. */
const MAX_BYTES = 900 * 1024
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))

export async function GET(req: Request) {
  const res = await requireBrokerCall(req, { user: true })
  if (!isUserGranted(res)) return res.denied ?? brokerError('internal_error', 500)

  const apps = await entitledApps(res.principal)
  const servers = await prisma.vdiDesktop.findMany({
    where: { poolId: { in: [...new Set(apps.map(a => a.poolId))] }, state: 'ready' },
    select: { poolId: true, publishedApps: true },
  })
  const icons = await prisma.vdiApp.findMany({ where: { id: { in: apps.map(a => a.id) }, icon: { not: null } }, select: { id: true, icon: true } })
  const iconOf = new Map(icons.map(({ id, icon }) => [id, icon]))
  const data = apps.map(app => ({
    id: app.id,
    name: app.name,
    poolId: app.poolId,
    poolName: app.pool.name,
    icon: null as string | null,
    program: app.path.split('\\').at(-1)!.toLowerCase(),
    identity: app.identity,
    ready: servers.some(s => s.poolId === app.poolId && holds(s, app)),
  }))

  // The icons come last, for as long as there is room. The first one too many ends it.
  let size = bytes({ data })
  for (const app of data) {
    const icon = iconOf.get(app.id)
    if (!icon) continue
    const base64 = Buffer.from(icon).toString('base64')
    size += bytes(base64) - bytes(null)
    if (size > MAX_BYTES) break
    app.icon = base64
  }
  return brokerData(data)
}
