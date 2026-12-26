// GET /broker/v1/me/desktops (roadmap#285): one card per pool the portal
// user is entitled to, with their desktop (power state and figures from the
// inventory cache, no PVE call of its own) or how many desktops are free.
import { prisma } from '@/lib/db/prisma'
import { desktopView } from '@/lib/vdi/api'
import { FREE, PREPARED } from '@/lib/vdi/assign'
import { isUserGranted, requireBrokerCall } from '@/lib/vdi/broker/guard'
import { brokerData, brokerError } from '@/lib/vdi/broker/http'
import { entitledPools } from '@/lib/vdi/entitlements'
import { desktopSystem } from '@/lib/vdi/linuxGuest'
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
      // Over RDP alone an unprepared desktop is not handed out; another protocol opens it.
      prisma.vdiDesktop.count({ where: { ...FREE, ...(pool.protocols.every(p => p === 'rdp') && PREPARED), poolId: pool.id } }),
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
      protocols: pool.protocols,
      os: system ? SEEN[system] : await templateOs(pool),
      desktop: view && {
        id: view.id, name: view.name, state: view.state, power: view.power, lastSessionEndAt: view.lastSessionEndAt,
        cpu: g?.cpu ?? null, maxcpu: g?.maxcpu ?? null, mem: g?.mem ?? null, maxmem: g?.maxmem ?? null, uptime: g?.uptime ?? null,
      },
      available,
    })
  }
  return brokerData(data)
}
