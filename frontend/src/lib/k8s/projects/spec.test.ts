import { describe, expect, it } from 'vitest'
import { DEFAULT_PROJECT_POD_SECURITY, MAX_PROJECT_DESCRIPTION, PROJECT_POD_SECURITY, parseProjectInput } from './spec'
import { isReservedKey } from '../namespaces/spec'

describe('parseProjectInput', () => {
  it('reads a name, a trimmed description and a quota', () => {
    expect(parseProjectInput({ name: 'web', description: '  Shop team ', quota: { cpu: '4', memory: '8Gi', pods: 50 } }))
      .toEqual({ ok: true, value: { name: 'web', description: 'Shop team', quota: { cpu: '4', memory: '8Gi', pods: 50 } } })
    expect(parseProjectInput({ name: 'web', description: '   ' })).toEqual({ ok: true, value: { name: 'web', description: null, quota: null } })
  })

  it('refuses a name that is no label, a long description, a bad quota', () => {
    expect(parseProjectInput({ name: 'Web Team' })).toEqual({ ok: false, error: 'invalid_name' })
    expect(parseProjectInput(null)).toEqual({ ok: false, error: 'invalid_name' })
    expect(parseProjectInput({ name: 'web', description: 'x'.repeat(MAX_PROJECT_DESCRIPTION + 1) })).toEqual({ ok: false, error: 'invalid_description' })
    expect(parseProjectInput({ name: 'web', description: 42 })).toEqual({ ok: false, error: 'invalid_description' })
    expect(parseProjectInput({ name: 'web', quota: { cpu: 'lots' } })).toEqual({ ok: false, error: 'invalid_quota' })
  })

  it('never lets a project owner pick privileged, and keeps the project label out of hand edits', () => {
    expect(PROJECT_POD_SECURITY).not.toContain('privileged')
    expect(PROJECT_POD_SECURITY).toContain(DEFAULT_PROJECT_POD_SECURITY)
    expect(isReservedKey('proxcenter.io/project')).toBe(true)
    expect(isReservedKey('proxcenter.io/team')).toBe(false)
  })
})
