import { describe, expect, it } from 'vitest'

import { canChangeTagWith, canCreateTagWith, isTagReadOnly, type TagAccess } from './tagAccessClient'

const access = (over: Partial<TagAccess> = {}): TagAccess => ({
  userAllow: 'list', privileged: false, freeform: false, allowedTags: ['web'], lockedTags: ['prod'], ...over,
})

describe('what a user may do with tags, from the tag-access answer', () => {
  it('stays open until the policy is known: the API enforces it', () => {
    expect(canChangeTagWith(null, 'any')).toBe(true)
    expect(canCreateTagWith(null)).toBe(true)
    expect(isTagReadOnly(null)).toBe(false)
  })

  it('lets a privileged user change every tag, registered ones included', () => {
    expect(canChangeTagWith(access({ privileged: true }), 'prod')).toBe(true)
    expect(canCreateTagWith(access({ privileged: true }))).toBe(true)
  })

  it('refuses a registered tag, then goes by the mode', () => {
    expect(canChangeTagWith(access(), 'prod')).toBe(false)
    expect(canChangeTagWith(access(), 'web')).toBe(true)
    expect(canChangeTagWith(access(), 'other')).toBe(false)
    expect(canChangeTagWith(access({ freeform: true }), 'other')).toBe(true)
    expect(canChangeTagWith(access({ freeform: true }), 'prod')).toBe(false)
    expect(canCreateTagWith(access())).toBe(false)
  })

  it('is read-only when no tag may be added at all', () => {
    expect(isTagReadOnly(access({ userAllow: 'none', allowedTags: [] }))).toBe(true)
    expect(isTagReadOnly(access())).toBe(false)
  })
})
