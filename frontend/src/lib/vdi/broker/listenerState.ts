/**
 * When the broker listener last fetched its config (roadmap#285). The route
 * /api/internal/vdi/broker-config records it; the admin UI shows the listener
 * as active while it is recent. Kept on globalThis: the route and the page
 * that reads it may be separate bundles of the same Node process.
 */
const KEY = Symbol.for('proxcenter.vdi.brokerConfigSeenAt')
type Holder = { [KEY]?: Date | null }
const holder = globalThis as unknown as Holder

export function markBrokerConfigSeen(at: Date = new Date()): void {
  holder[KEY] = at
}

export function getBrokerConfigSeenAt(): Date | null {
  return holder[KEY] ?? null
}

/** The listener is "active" while its last broker-config call is under this old. */
export const BROKER_LISTENER_ACTIVE_MS = 90_000

/** The configured broker port (VDI_BROKER_PORT) and whether its listener is alive. */
export function readBrokerListener(): { port: number | null; listener: 'disabled' | 'active' | 'inactive'; seenAt: Date | null } {
  const parsedPort = Number.parseInt(process.env.VDI_BROKER_PORT || '', 10)
  const port = parsedPort > 0 ? parsedPort : null
  const seenAt = getBrokerConfigSeenAt()
  const listener = port === null ? 'disabled' : seenAt && Date.now() - seenAt.getTime() < BROKER_LISTENER_ACTIVE_MS ? 'active' : 'inactive'
  return { port, listener, seenAt }
}
