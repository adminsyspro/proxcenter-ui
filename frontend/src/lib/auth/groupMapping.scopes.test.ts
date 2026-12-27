/** Scoped and pattern rows of the SSO group mapping (roadmap#59). */
import { describe, expect, it } from 'vitest'

import {
  claimedGroupNames,
  groupMappingError,
  matchMappingRow,
  normalizeGroupGrantMapping,
  normalizeGroupRoleEntries,
  projectGrantsToRoleMapping,
} from './groupMapping'

const ldap = (...groups: string[]) => claimedGroupNames(groups, { ldap: true })
const targets = (row: Parameters<typeof matchMappingRow>[0], names: Set<string>) => matchMappingRow(row, names).map(m => m.target)
const perTag = { group: 'vm-*', pattern: true, scope: 'tag', target: '*' } as const

describe('matchMappingRow', () => {
  it('derives one lower case tag per matching group, ignoring the case of the group', () => {
    expect(targets(perTag, ldap('CN=VM-Web01,OU=G,DC=x', 'cn=vm-db01,OU=G', 'cn=staff,OU=G', 'cn=vm-,OU=G'))).toEqual(['web01', 'db01'])
  })

  it('keeps the case of a pool, whose name PVE compares exactly', () => {
    expect(targets({ ...perTag, scope: 'pool' }, ldap('CN=vm-Prod,OU=G'))).toEqual(['Prod'])
  })

  it('puts the captured text in place as is, special replacement characters included', () => {
    expect(targets({ ...perTag, target: 'app-*' }, new Set(['vm-$&']))).toEqual(['app-$&'])
  })

  it('can pin the OU of the groups it trusts', () => {
    const pinned = { ...perTag, group: 'CN=vm-*,OU=Trusted,DC=x' }
    expect(targets(pinned, ldap('CN=vm-a,OU=Trusted,DC=x', 'CN=vm-b,OU=Self,DC=x'))).toEqual(['a'])
    // The * never spans two components of a DN.
    expect(targets(pinned, ldap('CN=vm-c,OU=Self,OU=Trusted,DC=x'))).toEqual([])
  })

  it('reads a * literally in a row that is not a pattern', () => {
    expect(matchMappingRow({ group: 'vm-*' }, ldap('cn=vm-web01'))).toEqual([])
    expect(matchMappingRow({ group: 'vm-*' }, new Set(['vm-*']))).toEqual([{ group: 'vm-*' }])
  })

  it('gives an unscoped pattern one grant however many groups match', () => {
    expect(matchMappingRow({ group: 'vm-*', pattern: true }, new Set(['vm-a', 'vm-b']))).toEqual([{ group: 'vm-a' }])
  })
})

describe('groupMappingError', () => {
  const row = { group: 'vm-*', role: 'role_vm_user', pattern: true, scope: 'tag', target: '*' }
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ['two wildcards', { group: 'a-*-*' }, 'exactly one *'],
    ['a pattern without a wildcard', { group: 'vm' }, 'exactly one *'],
    ['an unknown scope', { scope: 'vm' }, 'unknown scope vm'],
    ['a scope without a target', { target: '' }, 'needs a target'],
    ['a target without a scope', { scope: '' }, 'a target needs a scope'],
    ['a wildcard target on an exact group', { group: 'ops', pattern: false }, '* in a target'],
    ['a wildcard node', { scope: 'node' }, '* in a target'],
    ['a scoped super admin', { role: 'super_admin' }, 'ignores scopes'],
    ['a scope next to a vDC', { tenant: 't1', vdc: 'v1' }, 'already a scope'],
    ['a scope for every tenant', { tenant: '*' }, 'single tenant'],
    ['a node in a customer tenant', { tenant: 't1', scope: 'node', target: 'c:n' }, 'provider tenant'],
  ]

  it.each(cases)('refuses %s, and drops the row at sign-in instead of widening it', (_, over, message) => {
    const mapping = [{ ...row, ...over }]
    expect(groupMappingError(JSON.stringify(mapping))).toContain(message)
    expect(normalizeGroupGrantMapping(mapping)).toEqual([])
  })

  it('accepts valid rows, unfinished ones, legacy objects and garbage', () => {
    expect(groupMappingError([row, { group: '', role: 'x', scope: 'bad' }, null, { ...row, tenant: 't1' }])).toBeNull()
    expect(groupMappingError({ ops: 'role_viewer' })).toBeNull()
    expect(groupMappingError('{not json')).toBeNull()
  })
})

describe('normalizers', () => {
  it('keep the extras of a row and invent none', () => {
    const extras = { pattern: true, scope: 'tag', target: '*' }
    expect(normalizeGroupRoleEntries([{ group: ' vm-* ', role: 'r', ...extras }, { group: 'ops', role: 'r', scope: '', target: '' }])).toEqual([
      { group: 'vm-*', role: 'r', ...extras },
      { group: 'ops', role: 'r' },
    ])
  })

  it('leave scoped and pattern rows out of the flat legacy projection', () => {
    const grants = normalizeGroupGrantMapping([
      { group: 'a', role: 'r', scope: 'tag', target: 't' },
      { group: 'b*', role: 'r', pattern: true },
      { group: 'c', role: 'r' },
    ])
    expect({ ...projectGrantsToRoleMapping(grants) }).toEqual({ c: 'r' })
  })
})
