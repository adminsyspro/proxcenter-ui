import { describe, it, expect } from 'vitest'

import {
  buildTagPolicy, canChangeTag, changedTags, findTagDenial, mergeTagChange, parseTagAccessConfig, policyNeedsGuestTags, splitTags,
  type TagAccessConfig,
} from './tagAccess'

const config = (over: Partial<TagAccessConfig> = {}): TagAccessConfig => ({
  userAllow: 'free', allowList: [], registered: [], caseSensitive: false, ...over,
})

describe('splitTags', () => {
  it('splits on PVE separators and drops empties', () => {
    expect(splitTags('a;b, c  d;;')).toEqual(['a', 'b', 'c', 'd'])
  })

  it('accepts the array form GET /cluster/options returns', () => {
    expect(splitTags(['a', 'b;c'])).toEqual(['a', 'b', 'c'])
  })

  it('treats null and undefined as no tags', () => {
    expect(splitTags(null)).toEqual([])
    expect(splitTags(undefined)).toEqual([])
  })
})

describe('parseTagAccessConfig', () => {
  it('reads the object form PVE answers with', () => {
    expect(parseTagAccessConfig({
      'user-tag-access': { 'user-allow': 'list', 'user-allow-list': ['ok-1', 'ok-2'] },
      'registered-tags': ['reg'],
    })).toEqual({ userAllow: 'list', allowList: ['ok-1', 'ok-2'], registered: ['reg'], caseSensitive: false })
  })

  it('reads the property-string form', () => {
    expect(parseTagAccessConfig({
      'user-tag-access': 'user-allow=existing,user-allow-list=a;b',
      'registered-tags': 'r1;r2',
    })).toEqual({ userAllow: 'existing', allowList: ['a', 'b'], registered: ['r1', 'r2'], caseSensitive: false })
  })

  it.each([
    [{ 'case-sensitive': 1 }, true],
    [{ 'case-sensitive': '1' }, true],
    ['shape=full,case-sensitive=1', true],
    [{ 'case-sensitive': 0 }, false],
    ['shape=full', false],
  ])('reads case-sensitive from the tag style %j (#1630)', (tagStyle, expected) => {
    expect(parseTagAccessConfig({ 'tag-style': tagStyle }).caseSensitive).toBe(expected)
  })

  it('defaults to free with nothing set, like PVE', () => {
    expect(parseTagAccessConfig({})).toEqual(config())
    expect(parseTagAccessConfig(null)).toEqual(config())
  })

  it('falls back to free on an unknown mode', () => {
    expect(parseTagAccessConfig({ 'user-tag-access': { 'user-allow': 'bogus' } }).userAllow).toBe('free')
  })
})

describe('buildTagPolicy (get_allowed_tags)', () => {
  const guestTags = ['web', 'db', 'reg']

  it('free: guest tags and the allow-list, registered tags removed', () => {
    const p = buildTagPolicy(config({ allowList: ['extra'], registered: ['reg'] }), false, guestTags)
    expect([...p.allowed].sort((a, b) => a.localeCompare(b))).toEqual(['db', 'extra', 'web'])
    expect(p.freeform).toBe(true)
  })

  it('list: only the allow-list', () => {
    const p = buildTagPolicy(config({ userAllow: 'list', allowList: ['ok'] }), false, guestTags)
    expect([...p.allowed]).toEqual(['ok'])
    expect(p.freeform).toBe(false)
  })

  it('existing: allow-list plus the visible guest tags', () => {
    const p = buildTagPolicy(config({ userAllow: 'existing', allowList: ['ok'], registered: ['reg'] }), false, guestTags)
    expect([...p.allowed].sort((a, b) => a.localeCompare(b))).toEqual(['db', 'ok', 'web'])
  })

  it('none: nothing, not even the allow-list', () => {
    const p = buildTagPolicy(config({ userAllow: 'none', allowList: ['ok'] }), false, guestTags)
    expect(p.allowed.size).toBe(0)
  })

  it('privileged: everything, registered tags included', () => {
    const p = buildTagPolicy(config({ userAllow: 'none', allowList: ['ok'], registered: ['reg2'] }), true, guestTags)
    expect([...p.allowed].sort((a, b) => a.localeCompare(b))).toEqual(['db', 'ok', 'reg', 'reg2', 'web'])
  })

  it('keeps the visible guest tags apart from the allowed ones', () => {
    const p = buildTagPolicy(config({ userAllow: 'list' }), false, guestTags)
    expect([...p.guestTags].sort((a, b) => a.localeCompare(b))).toEqual(['db', 'reg', 'web'])
  })
})

describe('canChangeTag / findTagDenial (assert_tag_permissions)', () => {
  it('free lets any tag through except a registered one', () => {
    const p = buildTagPolicy(config({ registered: ['reg'] }), false, [])
    expect(canChangeTag(p, 'brand-new')).toBe(true)
    expect(findTagDenial(p, 'a', 'a;reg')).toEqual({ tag: 'reg', reason: 'registered' })
  })

  it('list refuses a tag outside the allow-list', () => {
    const p = buildTagPolicy(config({ userAllow: 'list', allowList: ['ok'] }), false, [])
    expect(findTagDenial(p, '', 'ok')).toBeNull()
    expect(findTagDenial(p, '', 'ok;other')).toEqual({ tag: 'other', reason: 'not-allowed' })
  })

  it('also checks removed tags, as PVE does', () => {
    const p = buildTagPolicy(config({ userAllow: 'list', allowList: ['ok'] }), false, [])
    expect(findTagDenial(p, 'ok;legacy', 'ok')).toEqual({ tag: 'legacy', reason: 'not-allowed' })
  })

  it('none refuses every change but not an unchanged value', () => {
    const p = buildTagPolicy(config({ userAllow: 'none' }), false, ['web'])
    expect(findTagDenial(p, 'web', 'web')).toBeNull()
    expect(findTagDenial(p, 'web', 'web;db')).toEqual({ tag: 'db', reason: 'not-allowed' })
    expect(findTagDenial(p, 'web', '')).toEqual({ tag: 'web', reason: 'not-allowed' })
  })

  it('a privileged user is never refused', () => {
    const p = buildTagPolicy(config({ userAllow: 'none', registered: ['reg'] }), true, [])
    expect(findTagDenial(p, '', 'reg;anything')).toBeNull()
  })
})

// Without `case-sensitive`, PVE lowercases a tag before writing it: PROD is the
// registered tag prod.
describe('tag case (#1630)', () => {
  const policy = (caseSensitive: boolean) =>
    buildTagPolicy(config({ registered: ['prod'], caseSensitive }), false, ['web'])

  it('refuses a registered tag typed in another case', () => {
    expect(findTagDenial(policy(false), 'web', 'web;PROD')).toEqual({ tag: 'prod', reason: 'registered' })
    expect(canChangeTag(policy(false), 'PROD')).toBe(false)
  })

  it('does not take a change of case for a change of tag', () => {
    expect(findTagDenial(policy(false), 'prod;web', 'PROD;web')).toBeNull()
  })

  it('tells the two apart on a case-sensitive datacenter', () => {
    expect(findTagDenial(policy(true), 'web', 'web;PROD')).toBeNull()
    expect(findTagDenial(policy(true), 'web', 'web;prod')).toEqual({ tag: 'prod', reason: 'registered' })
  })
})

// The editor sends the list it wants and the list it was showing; the guest may
// have been retagged in Proxmox in between (#1630).
describe('mergeTagChange', () => {
  it('keeps a tag renamed in Proxmox while the editor still showed the old name', () => {
    expect(mergeTagChange('new', 'old', 'old;extra')).toEqual(['new', 'extra'])
  })

  it('removes only the tag the user removed', () => {
    expect(mergeTagChange('a;b;added-in-pve', 'a;b', 'a')).toEqual(['a', 'added-in-pve'])
  })

  it('writes the wanted list as is, order included, when the guest did not change', () => {
    expect(mergeTagChange('a;b', 'b;a', 'c;b;a')).toEqual(['c', 'b', 'a'])
  })

  it('does not add twice a tag Proxmox already has', () => {
    expect(mergeTagChange('a;x', 'a', 'a;x')).toEqual(['a', 'x'])
  })

  it('leaves nothing when the last tag is removed', () => {
    expect(mergeTagChange('a', 'a', '')).toEqual([])
  })
})

describe('changedTags', () => {
  it('ignores order and separators', () => {
    expect(changedTags('a;b', 'b,a')).toEqual([])
  })

  it('counts duplicates like PVE', () => {
    expect(changedTags('a', 'a;a')).toEqual(['a'])
  })

  it('lists added and removed tags', () => {
    expect(changedTags('a;b', 'b;c').sort((a, b) => a.localeCompare(b))).toEqual(['a', 'c'])
  })
})

describe('policyNeedsGuestTags', () => {
  it('only the existing mode needs them to decide, and never for a privileged user', () => {
    expect(policyNeedsGuestTags(config({ userAllow: 'existing' }), false)).toBe(true)
    expect(policyNeedsGuestTags(config({ userAllow: 'existing' }), true)).toBe(false)
    expect(policyNeedsGuestTags(config({ userAllow: 'list' }), false)).toBe(false)
    expect(policyNeedsGuestTags(config(), false)).toBe(false)
  })
})
