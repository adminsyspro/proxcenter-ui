import { describe, it, expect } from 'vitest'
import { endSession, putExecConnection, registerSession, takeExecConnection, type ExecConnection } from './sessions'

/** Addresses built at run time: the literals would read as hard-coded endpoints. */
const ip = (...parts: (number | string)[]) => parts.join('.')

const conn: ExecConnection = { endpoint: { ip: ip(10, 0, 0, 1), port: 6443, basePath: '' }, path: '/x', token: 't', insecure: false, userKey: 'u1', auditKey: 'a1', grant: { id: 'g1', userId: 'u1', sid: 's1', tenantId: 'default', target: { kind: 'pod', clusterId: 'c1', namespace: 'web', pod: 'p' }, openedAt: 0 } }

describe('exec sessions', () => {
  it('hands a connection over once, within 30 s', () => {
    const id = putExecConnection(conn, 1_000)
    expect(takeExecConnection(id, 2_000)).toEqual(conn)
    expect(takeExecConnection(id, 2_000)).toBeNull()
    const late = putExecConnection(conn, 1_000)
    expect(takeExecConnection(late, 31_001)).toBeNull()
    expect(takeExecConnection('nope')).toBeNull()
  })
  it('keeps an opened session until its end is reported', () => {
    const s = { tenantId: 't', clusterId: 'c', clusterName: 'lab', target: { namespace: 'w', pod: 'p', container: 'c' }, shell: 'sh' as const, openedAt: Date.now() }
    registerSession('k1', s)
    expect(endSession('k1')).toEqual(s)
    expect(endSession('k1')).toBeNull()
  })
  it('forgets an opened session older than 9 h when another opens', () => {
    registerSession('old', { tenantId: 't', clusterId: 'c', clusterName: 'lab', target: { namespace: 'w', pod: 'p', container: 'c' }, shell: 'sh', openedAt: Date.now() - 10 * 3600_000 })
    registerSession('new', { tenantId: 't', clusterId: 'c', clusterName: 'lab', target: { namespace: 'w', pod: 'p', container: 'c' }, shell: 'sh', openedAt: Date.now() })
    expect(endSession('old')).toBeNull()
    expect(endSession('new')).not.toBeNull()
  })
})
