import { shellEscape } from '@/lib/ssh/exec'

import { nodeNetworks } from './deployPreflight'
import type { LatencyPair } from './stretchReadiness'

/*
   Round trip between the two sites of a future stretch cluster, measured on demand over SSH from
   nodes of one site to nodes of the other, on the network of the Ceph monitors. PVE's API gives no
   latency. `ping` only reads: nothing changes on the node, and it needs no root.
*/

const PING_COUNT = 10
const PING_INTERVAL_S = 0.2
const PING_TIMEOUT_S = 1
/** Longest a silent peer takes: every packet sent, then the wait of the last one, with a margin for the SSH session. */
export const latencyTimeoutMs = (peers: number) => 10_000 + peers * (PING_COUNT * PING_INTERVAL_S + PING_TIMEOUT_S + 2) * 1000

/** One shell round trip per node: a quiet ping of each peer, its summary printed after "peer <address>". */
export function siteLatencyCommand(peers: string[]): string {
  // The catalog takes MAX_NODES_PER_SITE addresses at most.
  return `for p in ${peers.map(shellEscape).join(' ')}; do echo "peer $p"; LC_ALL=C ping -n -q -c ${PING_COUNT} -i ${PING_INTERVAL_S} -W ${PING_TIMEOUT_S} "$p" 2>/dev/null; done; true`
}

type Summary = Pick<LatencyPair, 'avgMs' | 'maxMs' | 'lossPct'>

/** The summary of each peer that printed one. A peer without a loss line (no route, unknown host) is all lost. */
export function parseSiteLatency(output: string, peers: string[]): Map<string, Summary> {
  const wanted = new Set(peers)
  const out = new Map<string, Summary>()

  for (const block of output.split(/^peer /m).slice(1)) {
    const peer = block.split('\n', 1)[0].trim()

    if (!wanted.has(peer)) continue

    const loss = /([\d.]{1,9})% packet loss/.exec(block)
    const rtt = /^rtt min\/avg\/max\/mdev = [\d.]+\/([\d.]+)\/([\d.]+)\//m.exec(block)

    out.set(peer, { avgMs: rtt ? Number(rtt[1]) : null, maxMs: rtt ? Number(rtt[2]) : null, lossPct: loss ? Number(loss[1]) : 100 })
  }

  return out
}

/** The bare address in what PVE writes: "10.0.0.1:6789/0", "v2:10.0.0.1:3300/0", "[fd00::1]:6789/0". */
function bareAddress(addr: unknown): string | null {
  const m = typeof addr === 'string' ? /^(?:v[12]:)?(?:\[([0-9a-f:.]+)\]|([0-9.]+)):\d+/i.exec(addr) : null

  return m ? (m[1] ?? m[2]) : null
}

/** The address of each monitor's host. */
export function monitorAddresses(mons: unknown): Map<string, string> {
  const out = new Map<string, string>()

  for (const m of Array.isArray(mons) ? mons : []) {
    const addr = bareAddress(m?.addr)
    const host = m?.host ?? m?.name

    if (addr && typeof host === 'string') out.set(host, addr)
  }

  return out
}

/** The address of a node without a monitor on a network that holds one: the Ceph public network of its site. */
export function addressBesideMonitors(ifaces: unknown, monitors: Iterable<string>): string | null {
  const known = [...monitors]

  return nodeNetworks(ifaces).find(n => known.some(a => nodeNetworks([{ cidr: `${a}/${n.network.split('/')[1]}` }])[0]?.network === n.network))?.address ?? null
}
