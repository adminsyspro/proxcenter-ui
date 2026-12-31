// GET /broker/v1/me/desktops (roadmap#285): one card per pool the portal
// user is entitled to, with their desktop (power state and figures from the
// inventory cache, no PVE call of its own) or how many desktops are free. What
// cannot be opened, a pool made before RDP or a desktop held but never prepared
// for it, is listed without a protocol: the user reads that it is not ready.
import { prisma } from '@/lib/db/prisma'
import { desktopView } from '@/lib/vdi/api'
import { canOpen, FREE, PREPARED } from '@/lib/vdi/assign'
import { isUserGranted, requireBrokerCall } from '@/lib/vdi/broker/guard'
import { brokerData, brokerError } from '@/lib/vdi/broker/http'
import { entitledPools } from '@/lib/vdi/entitlements'
import { desktopSystem } from '@/lib/vdi/linuxGuest'
import { offersRdp } from '@/lib/vdi/rdpSteps'
import { isOurs } from '@/lib/vdi/reconcilerPass'
import { readGuests } from '@/lib/vdi/reconcilerRuntime'
import { type DesktopOs, templateOs } from '@/lib/vdi/templateOs'

export const runtime = 'nodejs'

/** The system of a desktop that was seen to run it when it was prepared, whatever its template is now. */
const SEEN: Record<'windows' | 'linux', DesktopOs> = { windows: { type: 'windows', name: 'Windows' }, linux: { type: 'linux', name: 'Linux' } }

export async function GET(req: Request) {
  const res = await requireBrokerCall(req, { user: true })
  if (!isUserGranted(res)) return res.denied ?? brokerError('internal_error', 500)
  const { principal } = res

  const pools = await entitledPools(principal)
  const guestsByConnection = new Map<string, Awaited<ReturnType<typeof readGuests>>>()
  const data = []
  for (const pool of pools) {
    if (!guestsByConnection.has(pool.connectionId)) guestsByConnection.set(pool.connectionId, await readGuests(pool.connectionId).catch(() => null))
    const [held, available] = await Promise.all([
      prisma.vdiDesktop.findFirst({ where: { poolId: pool.id, assignedVdiUserId: principal.vdiUserId, state: { in: ['assigned', 'in_use'] } } }),
      offersRdp(pool) ? prisma.vdiDesktop.count({ where: { ...FREE, ...PREPARED, poolId: pool.id } }) : 0,
    ])
    const inventory = guestsByConnection.get(pool.connectionId) ?? null
    // Never the figures of another VM that took the VMID.
    const guests = held && inventory && isOurs(held, inventory) ? inventory : null
    const view = held ? desktopView(held, guests) : null
    const g = held ? guests?.get(held.vmid) : undefined
    const system = desktopSystem(held?.machineSid ?? null)
    data.push({
      poolId: pool.id,
      poolName: pool.name,
      protocols: (held ? canOpen(pool, held) : offersRdp(pool)) ? ['rdp'] : [],
      os: system ? SEEN[system] : await templateOs(pool),
      desktop: view && {
        id: view.id, name: view.name, state: view.state, power: view.power, lastSessionEndAt: view.lastSessionEndAt,
        cpu: g?.cpu ?? null, maxcpu: g?.maxcpu ?? null, mem: g?.mem ?? null, maxmem: g?.maxmem ?? null, uptime: g?.uptime ?? null,
      },
      available,
      canRestart: pool.allowRestart,
    })
  }
  return brokerData(data)
}
