import { describe, expect, it } from 'vitest'
import { grantsEmpty, grantsEqual, limitGrants, planGrants, readGrants, serviceAccountName, validLimit, validTtlHours, type AccessScopes } from './plan'

const ALL = { all: true as const }
const none = { all: false as const, namespaces: new Set<string>(), projects: [] }
const ns = (...names: string[]) => ({ all: false as const, namespaces: new Set(names), projects: [{ id: 'p1', name: 'web' }] })
const scopes = (over: Partial<AccessScopes>): AccessScopes => ({ view: none, manage: none, exec: none, owner: none, podAccess: true, ...over })

describe('planGrants', () => {
  it('gives nothing without a right', () => {
    const g = planGrants(scopes({}))
    expect(g).toEqual({ cluster: null, namespaces: {} })
    expect(grantsEmpty(g)).toBe(true)
  })

  it('over the whole cluster: administrator with manage and exec, else read-only', () => {
    expect(planGrants(scopes({ view: ALL, manage: ALL, exec: ALL }))).toEqual({ cluster: 'cluster-admin', namespaces: {} })
    expect(planGrants(scopes({ view: ALL }))).toEqual({ cluster: 'view', namespaces: {} })
    // Writing with kubectl is opening shells: no write level without k8s.exec.
    expect(planGrants(scopes({ view: ALL, manage: ALL }))).toEqual({ cluster: 'view', namespaces: {} })
  })

  it('in a project: admin for its owner, edit for a member, view for a reader', () => {
    expect(planGrants(scopes({ view: ns('a', 'b'), manage: ns('a', 'b'), exec: ns('a', 'b'), owner: ns('a') })))
      .toEqual({ cluster: null, namespaces: { a: 'admin', b: 'edit' } })
    expect(planGrants(scopes({ view: ns('a') }))).toEqual({ cluster: null, namespaces: { a: 'view' } })
    expect(planGrants(scopes({ view: ns('a'), manage: ns('a') }))).toEqual({ cluster: null, namespaces: { a: 'view' } })
  })

  it('reads only everywhere when the platform turned the pod terminal off', () => {
    expect(planGrants(scopes({ view: ALL, manage: ALL, exec: ALL, podAccess: false }))).toEqual({ cluster: 'view', namespaces: {} })
    expect(planGrants(scopes({ view: ns('a'), manage: ns('a'), exec: ns('a'), owner: ns('a'), podAccess: false }))).toEqual({ cluster: null, namespaces: { a: 'view' } })
  })

  it('adds a project to a cluster-wide read, without repeating the read', () => {
    expect(planGrants(scopes({ view: ALL, manage: ns('a'), exec: ns('a') }))).toEqual({ cluster: 'view', namespaces: { a: 'edit' } })
    expect(planGrants(scopes({ view: ALL, manage: ns('a') }))).toEqual({ cluster: 'view', namespaces: {} })
  })

  it('never gives a namespace the user does not view', () => {
    expect(planGrants(scopes({ manage: ns('a'), exec: ns('a') }))).toEqual({ cluster: null, namespaces: {} })
  })
})

describe('limitGrants', () => {
  it('leaves the grants as they are without a ceiling', () => {
    const g = { cluster: null, namespaces: { a: 'admin' as const } }
    expect(limitGrants(g, null)).toBe(g)
  })

  it('reads only under a read ceiling, over the cluster and in every namespace', () => {
    expect(limitGrants({ cluster: 'cluster-admin', namespaces: {} }, 'read')).toEqual({ cluster: 'view', namespaces: {} })
    expect(limitGrants({ cluster: null, namespaces: { a: 'admin', b: 'edit', c: 'view' } }, 'read'))
      .toEqual({ cluster: null, namespaces: { a: 'view', b: 'view', c: 'view' } })
    // The cluster-wide read covers the project namespaces.
    expect(limitGrants({ cluster: 'view', namespaces: { a: 'edit' } }, 'read')).toEqual({ cluster: 'view', namespaces: {} })
  })

  it('never adds anything', () => {
    expect(limitGrants({ cluster: null, namespaces: {} }, 'read')).toEqual({ cluster: null, namespaces: {} })
    expect(grantsEmpty(limitGrants({ cluster: 'cluster-admin', namespaces: { a: 'admin' } }, 'none'))).toBe(true)
  })

  it('knows only its two ceilings', () => {
    expect(['read', 'none'].every(validLimit)).toBe(true)
    expect(['view', 'edit', '', null, 1].some(validLimit)).toBe(false)
  })
})

describe('grants and names', () => {
  it('compares and reads grants back, dropping what it does not know', () => {
    expect(grantsEqual({ cluster: null, namespaces: { a: 'edit', b: 'view' } }, { cluster: null, namespaces: { b: 'view', a: 'edit' } })).toBe(true)
    expect(grantsEqual({ cluster: 'view', namespaces: {} }, { cluster: null, namespaces: {} })).toBe(false)
    expect(grantsEqual({ cluster: null, namespaces: { a: 'edit' } }, { cluster: null, namespaces: { a: 'admin' } })).toBe(false)
    expect(readGrants({ cluster: 'root', namespaces: { a: 'edit', b: 'owner' } })).toEqual({ cluster: null, namespaces: { a: 'edit' } })
    expect(readGrants(null)).toEqual({ cluster: null, namespaces: {} })
  })

  it('names a ServiceAccount after the user without showing its id, and bounds the lifetime', () => {
    const name = serviceAccountName('user-1')
    expect(name).toMatch(/^pxc-[0-9a-f]{20}$/)
    expect(serviceAccountName('user-1')).toBe(name)
    expect(serviceAccountName('user-2')).not.toBe(name)
    expect([1, 8, 24].every(validTtlHours)).toBe(true)
    expect([0, 25, 1.5, '8', null].some(validTtlHours)).toBe(false)
  })
})
