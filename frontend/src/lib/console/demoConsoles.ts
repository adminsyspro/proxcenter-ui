/**
 * The consoles of the public demo. A demo has no Proxmox to ask a ticket of,
 * so a console window there shows a simulated screen instead of a console
 * page; and a new tab starts with a few consoles minimized in the task bar,
 * so a visitor finds the feature without looking for it. The guests are
 * running ones of the demo inventory (src/lib/demo/mock-data.json).
 */

import type { ConsoleWin, PersistedWin } from './windows'

/** The public demo build (NEXT_PUBLIC_DEMO_MODE, as DemoBanner reads it). */
export const isDemoConsoles = () => process.env.NEXT_PUBLIC_DEMO_MODE === 'true'

/** Set once a tab got its demo consoles: closed, they do not come back on reload. */
export const DEMO_CONSOLES_SEEDED_KEY = 'proxcenter.consoleWindows.demoSeeded'

const DEMO_CONNECTION = 'demo-pve-cluster-001'

const guest = (vmid: string, name: string, node: string, i: number): PersistedWin => ({
  connId: DEMO_CONNECTION,
  type: 'qemu',
  node,
  vmid,
  protocol: 'novnc',
  name,
  x: 240 + i * 28,
  y: 72 + i * 28,
  w: 1024,
  h: 680,
  z: i + 1,
  minimized: true,
  maximized: false,
})

export const DEMO_CONSOLE_WINDOWS: PersistedWin[] = [
  guest('100', 'web-prod-01', 'pve-node-01', 0),
  guest('115', 'db-pgsql-prod-01', 'pve-node-08', 1),
  guest('133', 'grafana-01', 'pve-node-08', 2),
  guest('139', 'dns-master', 'pve-node-07', 3),
]

/** What the simulated screen of a demo console shows: a guest waiting for a login. */
export function demoScreenLines(w: Pick<ConsoleWin, 'name' | 'vmid' | 'type'>): string[] {
  const host = w.name ?? `${w.type === 'lxc' ? 'ct' : 'vm'}${w.vmid}`

  return [`Debian GNU/Linux 12 ${host} tty1`, '', `${host} login: `]
}
