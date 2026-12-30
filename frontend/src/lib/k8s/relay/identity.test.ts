import { createHmac, randomBytes } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { CLUSTER_GROUPS, deriveIdentityKey, namespaceGroup, relayGroups, relayUserName, signIdentity, validRelayName, type RelayIdentity } from './identity'

const id: RelayIdentity = {
  tid: 'tok1', uid: 'u1', email: 'a@b.c', ten: 'default', cid: 'c1',
  user: 'proxcenter:user:a@b.c', groups: ['proxcenter:cluster-view'], ip: '10.0.0.1', exp: 1_900_000_000,
}

describe('signIdentity', () => {
  it('builds v1.<payload>.<mac> with the derived key, as the orchestrator checks it', () => {
    const appSecret = randomBytes(16).toString('hex')
    const key = deriveIdentityKey(appSecret)
    expect(key.equals(createHmac('sha256', appSecret).update('proxcenter k8s relay identity v1').digest())).toBe(true)
    const header = signIdentity(key, id)
    const [version, payload, mac] = header.split('.')
    expect(version).toBe('v1')
    expect(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))).toEqual(id)
    expect(mac).toBe(createHmac('sha256', key).update(`v1.${payload}`).digest('base64url'))
    expect(header).not.toMatch(/[+/=]/)
  })

  it('signs differently under another secret', () => {
    expect(signIdentity(deriveIdentityKey(randomBytes(16).toString('hex')), id)).not.toBe(signIdentity(deriveIdentityKey(randomBytes(16).toString('hex')), id))
  })
})

describe('validRelayName', () => {
  it.each([
    ['proxcenter:user:a@b.c', true],
    ['proxcenter:', false],
    ['system:masters', false],
    ['proxcenter:a,b', false],
    ['proxcenter:a b', false],
    ['proxcenter:é', false],
    [`proxcenter:${'x'.repeat(245)}`, true],
    [`proxcenter:${'x'.repeat(246)}`, false],
  ])('%s → %s', (name, ok) => expect(validRelayName(name)).toBe(ok))
})

describe('relayUserName', () => {
  it('uses the email, lower-cased', () => expect(relayUserName('u1', 'Alice@Example.com')).toBe('proxcenter:user:alice@example.com'))
  it('falls back to the id for an email the API server could not carry', () => {
    expect(relayUserName('u1', 'élise@exemple.fr')).toBe('proxcenter:user-id:u1')
    expect(relayUserName('u1', 'a,b@c.d')).toBe('proxcenter:user-id:u1')
  })
})

describe('relayGroups', () => {
  it('maps the whole cluster and each namespace to its group', () => {
    expect(relayGroups({ cluster: 'view', namespaces: { team: 'edit', ops: 'admin' } })).toEqual([
      CLUSTER_GROUPS.view, namespaceGroup('team', 'edit'), namespaceGroup('ops', 'admin'),
    ])
    expect(relayGroups({ cluster: 'cluster-admin', namespaces: {} })).toEqual(['proxcenter:cluster-admin'])
    expect(relayGroups({ cluster: null, namespaces: {} })).toEqual([])
  })

  it('names the namespace in the group, so a role in one namespace reaches no other', () => {
    expect(namespaceGroup('team', 'edit')).toBe('proxcenter:ns:team:edit')
    expect(validRelayName(namespaceGroup('a'.repeat(63), 'admin'))).toBe(true)
  })
})
