export type { CephLive } from './live'

export interface CephHealthIssue {
  name: string
  severity: 'HEALTH_ERR' | 'HEALTH_WARN' | (string & {})
  summary: string
  detail: { message: string }[]
}

export type CockpitTab = 'overview' | 'osd' | 'pools' | 'crush' | 'services' | 'perf' | 'logs'

export type CockpitItem =
  | { kind: 'osd'; id: number }
  | { kind: 'pool'; name: string }
  | { kind: 'service'; name: string }

export type OsdFilter = 'all' | 'problem' | 'down' | 'out'

export type CephRange = 'live' | '1h' | '24h' | '7d' | '30d'

export interface CephCrushNode {
  id: number
  name: string
  type: string
  type_id?: number
  status?: string
  children?: CephCrushNode[]
}

export interface CephCrushRuleStep {
  op: string
  type: string
  num: number
  item: number
  item_name: string
}

export interface CephCrushRule {
  id: number
  name: string
  steps: CephCrushRuleStep[]
}

/**
 * Objet `cephData` rendu par GET /api/v1/connections/[id]/ceph (champ `data`).
 * Reflet de la construction dans la route : si la route change, ce type suit.
 */
export interface CephInventory {
  hasCeph: true
  nodeName: string
  /** The PVE nodes of the connection, as /nodes lists them: where an OSD's CRUSH host is resolved to a node. */
  pveNodes?: string[]
  /** PVE status of each node of `pveNodes` (online, offline, unknown, maintenance...): the dot of the node glyph. */
  pveNodeStatus?: Record<string, string>
  health: {
    status: string
    checks: CephHealthIssue[]
    numChecks: number
  }
  capacity: {
    totalBytes: number
    usedBytes: number
    availBytes: number
    usedPct: number
    totalFormatted: string
    usedFormatted: string
    availFormatted: string
    rawTotalBytes: number
    rawUsedBytes: number
    rawTotalFormatted: string
    rawUsedFormatted: string
  }
  performance: {
    readBytesSec: number
    writeBytesSec: number
    readOpsSec: number
    writeOpsSec: number
    readFormatted: string
    writeFormatted: string
    totalIops: number
  }
  pgs: {
    total: number
    states: { state_name: string; count: number }[]
  }
  osds: {
    total: number
    up: number
    in: number
    down: number
    out: number
    list: {
      id: number
      name: string
      host: string
      status: string
      up: boolean
      in: boolean
      deviceClass: string
      totalBytes: number
      usedBytes: number
      availBytes: number
      usedPct: number
      commitLatencyMs: number
      applyLatencyMs: number
      reweight?: number
      pgs?: number
      version: string | null
      /** bluestore, from PVE's osdtype. */
      osdType?: string | null
      /** Block device of the data, of the DB and of the WAL (null: none, or not reported). */
      dataDevice?: string | null
      dbDevice?: string | null
      walDevice?: string | null
    }[]
  }
  monitors: {
    total: number
    inQuorum: number
    quorumNames: string[]
    list: {
      name: string
      host: string
      addr: string
      rank?: number
      inQuorum: boolean
      leader: boolean
      /** ceph_version_short of PVE's monitor list; null when not reported. */
      version?: string | null
      /** The service state PVE reports ("running", "stopped"); absent on older servers. */
      state?: string | null
      /** CRUSH location the monitor was started with ({ datacenter: 'a' }), null when it has none. Absent on older servers. */
      crushLocation?: Record<string, string> | null
      storeStats: unknown
    }[]
  }
  /**
   * Free space of the filesystem of each monitor's node (rootfs of /nodes/{n}/status, the base Ceph itself uses for MON_DISK_*).
   * A node that could not be read has no entry. Absent on older servers.
   */
  monDisk?: { mon: string; node: string; availBytes: number; totalBytes: number; availPct: number }[]
  pools: {
    total: number
    list: {
      id: number
      name: string
      size: number
      minSize: number
      pgNum: number
      /** PG count the cluster is moving to (autoscale_status.pg_num_target); equals pgNum when nothing is under way. */
      pgNumTarget: number
      /** What the autoscaler would pick (pg_num_ideal) and what it will settle on (pg_num_final): recommendations, null when not reported. */
      pgNumIdeal?: number | null
      pgNumFinal?: number | null
      type: string
      application: 'cephfs' | 'rbd'
      crushRule: number
      crushRuleName: string | null
      crushRootId: number | null
      pgAutoscaleMode: string
      bytesUsed: number
      maxAvail: number
      objects: number
      bytesUsedFormatted: string
      maxAvailFormatted: string
      percentUsed: number
      /** Quotas of the pool, when the route reports them (0 or absent: none). PVE's pool list does not carry them today. */
      quotaBytes?: number
      quotaObjects?: number
    }[]
  }
  mds: {
    total: number
    list: {
      name: string
      host: string
      addr: string
      state: string
      rank?: number
      version?: string | null
    }[]
  }
  /** Reads PVE refused or did not answer: the matching list is empty for want of an answer. Absent when every read came back. */
  unread?: ('osds' | 'pools')[]
  /** Stretch mode as the monmap and the health checks report it. Absent on older servers. */
  stretch?: {
    enabled: boolean
    tiebreaker: string | null
    degraded: boolean
    recovering: boolean
    /** How the monitors elect their leader: 1 classic, 2 disallow, 3 connectivity (the one stretch mode needs). Null when not reported. */
    electionStrategy?: number | null
  }
  /**
   * Corosync votes, read only when the CRUSH tree spreads over several sites. Null when PVE refused the read
   * or the node is not clustered; absent when it was not read.
   */
  corosync?: { nodes: { name: string; votes: number; online: boolean }[]; qdevice: boolean } | null
  /**
   * What HA would start again elsewhere if a node went, and the memory free on the online nodes. Read under the same
   * conditions as the Corosync votes, null when PVE refused it.
   */
  ha?: {
    nodes: { name: string; free: number }[]
    /** `id` as HA names it ("vm:100"); `on`: the only nodes a strict rule leaves it. */
    guests: { id: string; label: string; node: string; mem: number; on?: string[] }[]
    /** Guests that affinity rules keep on one node, or on different ones. */
    together: string[][]
    apart: string[][]
    /** Running guests HA does not manage. */
    unmanaged: number
  } | null
  crushTree: CephCrushNode[]
  crushRules: CephCrushRule[]
  managers: {
    active: { name: string; host: string; version?: string | null; addr?: string | null } | null
    standbys: { name: string; host: string; version?: string | null; addr?: string | null }[]
    /** Managers PVE lists that the mgrmap does not carry (stopped daemons): listed so that they can be started again. Absent on older servers. */
    stopped?: { name: string; host: string; version?: string | null; addr?: string | null }[]
  }
}

/** Element OSD de l'inventaire (`osds.list`). */
export type CephOsd = CephInventory['osds']['list'][number]
