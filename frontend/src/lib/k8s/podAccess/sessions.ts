import { randomUUID } from 'node:crypto'
import type { PinnedEndpoint } from './endpoint'
import type { PodTarget, Shell } from './target'
import type { ConsoleGrant } from '@/lib/console/rightsCheck'

// A terminal session, from the route that opens it to ws-proxy that carries
// it. The browser holds only the id of a single-use entry (30 s); ws-proxy
// trades it for what the connection needs. The opened session stays known
// here until ws-proxy reports its end, so the closing audit row names the
// same user, tenant and container as the opening one.

/** What ws-proxy needs to open the exec stream. Never sent to the browser. */
export interface ExecConnection {
  endpoint: PinnedEndpoint
  path: string
  caData?: string
  certData?: string
  keyData?: string
  token?: string
  insecure: boolean
  /** The session's opener, for ws-proxy's per-user limit. */
  userKey: string
  /** Key of the opened session, sent back with the end report. */
  auditKey: string
  /** Who opened it, on what: ws-proxy has it checked again while it stays open (roadmap#298). */
  grant: ConsoleGrant
}

export interface OpenSession {
  tenantId: string
  userId?: string
  userEmail?: string
  clusterId: string
  clusterName: string
  target: PodTarget
  shell: Shell
  openedAt: number
}

/** ws-proxy closes a session after 8 h; an entry lives a little longer, then goes unreported. */
const OPEN_TTL_MS = 9 * 60 * 60 * 1000
const MAX_OPEN = 1000
/** The browser has this long to open the WebSocket. */
const PENDING_TTL_MS = 30_000
const MAX_PENDING = 1000

// On globalThis: the route that opens a session and the internal routes of
// ws-proxy are separate bundles, and the dev server gives each its own copy
// of this module; one process, one store.
type Store = { pending: Map<string, { conn: ExecConnection; expiresAt: number }>; open: Map<string, OpenSession> }
const g = globalThis as typeof globalThis & { __pxcK8sExecSessions?: Store }
const store: Store = (g.__pxcK8sExecSessions ??= { pending: new Map(), open: new Map() })
const open = store.open

function prune(now: number): void {
  for (const [k, s] of open) if (now - s.openedAt > OPEN_TTL_MS) open.delete(k)
  while (open.size >= MAX_OPEN) {
    const oldest = open.keys().next().value
    if (oldest === undefined) break
    open.delete(oldest)
  }
}

export function registerSession(auditKey: string, session: OpenSession): void {
  prune(Date.now())
  open.set(auditKey, session)
}

export function endSession(auditKey: string): OpenSession | null {
  const s = open.get(auditKey) ?? null
  open.delete(auditKey)
  return s
}

/** Keeps the connection for ws-proxy; the id is all the browser gets. */
export function putExecConnection(conn: ExecConnection, now = Date.now()): string {
  for (const [k, v] of store.pending) if (v.expiresAt <= now) store.pending.delete(k)
  if (store.pending.size >= MAX_PENDING) {
    const oldest = store.pending.keys().next().value
    if (oldest !== undefined) store.pending.delete(oldest)
  }
  const id = randomUUID()
  store.pending.set(id, { conn, expiresAt: now + PENDING_TTL_MS })
  return id
}

/** Single use: the entry goes at the first read, expired or not. */
export function takeExecConnection(id: string, now = Date.now()): ExecConnection | null {
  const entry = store.pending.get(id)
  store.pending.delete(id)
  return entry && entry.expiresAt > now ? entry.conn : null
}
