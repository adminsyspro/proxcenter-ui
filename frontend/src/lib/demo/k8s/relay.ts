// Demo kubectl relay of a cluster: on for production, with a few sessions an
// administrator would see (one holding an exec and a watch open), off elsewhere.
// Shapes of /k8s/clusters/[id]/relay and /relay/sessions.

import type { RelaySession } from '@/lib/k8s/relay/sessions'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const iso = (msAgo: number) => new Date(Date.now() - msAgo).toISOString()
const isoIn = (ms: number) => new Date(Date.now() + ms).toISOString()

const RELAY_ON = new Set(['demo-k8s-prod'])
const KUBECTL = 'kubectl/v1.37.4 (linux/amd64) kubernetes/5b0b1c4'

function session(id: string, email: string, s: Partial<RelaySession>): RelaySession {
  return {
    id, userId: `demo-user-${id}`, userEmail: email, prefix: `pxck_${id.slice(-4)}`, state: 'active',
    issuedAt: iso(2 * HOUR), expiresAt: isoIn(6 * HOUR), revokedAt: null, revokedBy: null, revokedReason: null,
    lastUsedAt: iso(MIN), lastIp: '10.20.0.14', client: KUBECTL, calls: 0, lastCallAt: iso(MIN), streams: [], ...s,
  }
}

function sessionsOf(clusterId: string): RelaySession[] {
  if (!RELAY_ON.has(clusterId)) return []
  return [
    session('rt01', 'admin@demo.proxcenter.io', {
      calls: 412, lastIp: '10.20.0.14', lastUsedAt: iso(20_000), lastCallAt: iso(20_000),
      streams: [
        { id: 's1', kind: 'exec', resource: 'pods', namespace: 'shop', name: 'web-7d9c8b6f4-k2x8p', clientIp: '10.20.0.14', startedAt: iso(14 * MIN) },
        { id: 's2', kind: 'watch', resource: 'pods', namespace: 'shop', name: '', clientIp: '10.20.0.14', startedAt: iso(32 * MIN) },
      ],
    }),
    session('rt02', 'alice@demo.proxcenter.io', { calls: 57, issuedAt: iso(5 * HOUR), expiresAt: isoIn(3 * HOUR), lastIp: '10.20.0.31', lastUsedAt: iso(9 * MIN), lastCallAt: iso(9 * MIN), client: 'k9s/v0.50.6 (linux/amd64)' }),
    session('rt03', 'bob@acme.example', { calls: 3, issuedAt: iso(40 * MIN), expiresAt: isoIn(HOUR), lastIp: '10.20.4.7', lastUsedAt: iso(38 * MIN), lastCallAt: iso(38 * MIN) }),
    session('rt04', 'alice@demo.proxcenter.io', { state: 'expired', calls: 128, issuedAt: iso(DAY + 8 * HOUR), expiresAt: iso(DAY), lastUsedAt: iso(DAY + HOUR), lastCallAt: iso(DAY + HOUR), lastIp: '10.20.0.31' }),
    session('rt05', 'bob@acme.example', {
      state: 'revoked', calls: 19, issuedAt: iso(3 * DAY), expiresAt: iso(3 * DAY - 8 * HOUR), revokedAt: iso(3 * DAY - 2 * HOUR),
      revokedBy: 'admin@demo.proxcenter.io', revokedReason: 'ended from the sessions view', lastUsedAt: iso(3 * DAY - 2 * HOUR), lastCallAt: iso(3 * DAY - 2 * HOUR), lastIp: '10.20.4.7',
    }),
  ]
}

const record = (s: RelaySession) => ({ id: s.id, userId: s.userId, userEmail: s.userEmail, prefix: s.prefix, issuedAt: s.issuedAt, expiresAt: s.expiresAt, lastUsedAt: s.lastUsedAt, lastIp: s.lastIp })

/** GET /k8s/clusters/[id]/relay: the demo user is a cluster administrator holding a token on production. */
export function demoRelay(clusterId: string) {
  const live = sessionsOf(clusterId).filter(s => s.state === 'active')
  const mine = live.find(s => s.userEmail === 'admin@demo.proxcenter.io')
  return {
    enabled: RELAY_ON.has(clusterId), ttlHours: 8, retentionDays: 90, https: true, twoFactor: true, passwordRequired: true,
    grants: { cluster: 'cluster-admin', namespaces: {} }, limit: null,
    token: mine ? record(mine) : null, canManage: true, tokens: live.map(record),
  }
}

/** GET /k8s/clusters/[id]/relay/sessions?state=active|past, one page. */
export function demoRelaySessions(clusterId: string, q: URLSearchParams) {
  const state = q.get('state') === 'past' ? 'past' : 'active'
  const page = Math.max(0, Number(q.get('page')) || 0)
  const pageSize = Math.min(100, Math.max(1, Number(q.get('pageSize')) || 25))
  const all = sessionsOf(clusterId).filter(s => (state === 'active' ? s.state === 'active' : s.state !== 'active'))
  return {
    enabled: RELAY_ON.has(clusterId), retentionDays: 90, state, page,
    total: all.length, sessions: all.slice(page * pageSize, (page + 1) * pageSize),
  }
}
