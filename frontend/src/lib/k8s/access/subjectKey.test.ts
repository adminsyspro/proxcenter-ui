import { describe, expect, it } from 'vitest'
import { subjectKey, subjectRef } from './subjectKey'

describe('subjectKey', () => {
  it('keys users, groups and service accounts', () => {
    expect(subjectKey('User', 'alice')).toBe('user:alice')
    expect(subjectKey('Group', 'devs')).toBe('group:devs')
    expect(subjectKey('ServiceAccount', 'a', 'ci')).toBe('sa:ci/a')
  })

  it('reads a service account written as a user', () => {
    expect(subjectKey('User', 'system:serviceaccount:ci:x')).toBe('sa:ci/x')
    expect(subjectKey('User', 'system:serviceaccount:bad')).toBe('user:system:serviceaccount:bad')
    expect(subjectKey('User', 'system:serviceaccount::x')).toBe('user:system:serviceaccount::x')
  })
})

describe('subjectRef', () => {
  it('gives a binding subject its kind, namespace and key', () => {
    expect(subjectRef({ kind: 'ServiceAccount', name: 'a' }, 'ci')).toEqual({ kind: 'ServiceAccount', name: 'a', namespace: 'ci', key: 'sa:ci/a' })
    expect(subjectRef({ kind: 'User', name: 'system:serviceaccount:ci:x' })).toEqual({ kind: 'ServiceAccount', name: 'x', namespace: 'ci', key: 'sa:ci/x' })
    expect(subjectRef({ kind: 'Group', name: 'devs' })).toEqual({ kind: 'Group', name: 'devs', key: 'group:devs' })
    expect(subjectRef({ kind: 'Robot', name: 'r' })).toBeNull()
  })
})
